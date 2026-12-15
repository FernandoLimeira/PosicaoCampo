"""Chuva da Produção Agrícola: frentes dos lançamentos de Frentes e serviços, setor e permissões."""
import io
import json
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from backend import config
from backend.models import database as db, field_rain, production_rain as rain, storage
from backend.models.module_access import MODULES
from backend.models.production import save_items_sheet
from backend.models.production.entries import ProductionItemConflict
from backend.models.production_rain_points import list_rain_points, save_rain_point
from backend.services.operational_shifts import shift_period

BRASILIA = timezone(timedelta(hours=-3))
NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=BRASILIA).timestamp())  # 10/12/2026, turno B


class ProductionRainDatabase(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        for key, value in {"DATA_DIR": root, "AUTH_DB_PATH": root / "usuarios.db",
                           "OPERATIONS_DB_PATH": root / "dados.db", "LEGACY_DB_PATH": root / "legacy.db"}.items():
            setting = patch.object(config, key, value)
            setting.start()
            self.addCleanup(setting.stop)
        db.init_db()
        self.admin = db.create_or_update_admin("Admin", "Admin-password-42")
        db.initialize_units([{"code": code, "name": d["name"], "rows": [], "metrics": [], "rain": []}
                             for code, d in db.UNIT_DEFINITIONS.items()], self.admin["id"])
        for sector, section, description in (("3002", "1", "FAZENDA MOSQUITO"), ("3001", "1", "FAZENDA MOSQUITO"), ("4", "1", "IZAURA")):
            db.save_sector_base_item(sector, section, description, self.admin["id"])
        now = int(time.time())
        with storage.connection() as conn:
            conn.execute("INSERT INTO production_groups(id,name,created_at,updated_at) VALUES (900,'Grupo Teste Chuva',?,?)", (now, now))
            for front_id, name, units in ((901, "Preparo de solo", ("NRD", "PPT")), (902, "Cobrição", ("NRD",)),
                                          (903, "Colheita Muda", ("NRD",)), (904, "Inativa", ("NRD",))):
                conn.execute("INSERT INTO production_service_fronts(id,group_id,name,is_active,created_at,updated_at) VALUES (?,?,?,?,?,?)",
                             (front_id, 900, name, 0 if name == "Inativa" else 1, now, now))
                for unit in units:
                    conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (?,?)", (front_id, unit))

    def entry(self, unit, work_date, front_id, sector, section=""):
        now = int(time.time())
        with storage.connection() as conn:
            name = conn.execute("SELECT name FROM production_service_fronts WHERE id=?", (front_id,)).fetchone()[0]
            conn.execute("""INSERT INTO production_daily_entries(work_date,unit_code,service_front_id,service_name,group_name,sector,section,status,created_at,updated_at)
                            VALUES (?,?,?,?,?,?,?,?,?,?)""", (work_date, unit, front_id, name, "Preparo e Plantio", sector, section, "EM ATIVIDADE", now, now))

    def launch(self, unit, work_date, shift, volumes, now=NOW):
        return rain.save_production_rain_shift({"unit": unit, "date": work_date, "shift": shift, "volumes": volumes},
                                               self.admin["id"], now=now)


class ProductionRainModelTests(ProductionRainDatabase):
    def test_board_defaults_to_today_even_when_the_only_launch_was_yesterday(self):
        previous, today = "2026-12-09", "2026-12-10"
        self.entry("NRD", previous, 901, "3001")
        self.entry("NRD", today, 901, "3001")
        self.launch("NRD", previous, "C", {"901@3001": 12})

        board = rain.production_rain_board("NRD", now=NOW)
        self.assertEqual((board["reference"]["date"], board["reference"]["shift"]), (today, "B"))
        self.assertEqual((board["unit"]["locations"][0]["values"], board["unit"]["locations"][0]["accumulated"]),
                         ([None, None], 12))
        past = rain.production_rain_board("NRD", previous, "C", now=NOW)
        self.assertEqual(past["unit"]["locations"][0]["values"], [None, None, 12])
        self.assertEqual(rain.production_rain_report(now=NOW, units=("NRD",))["reference"]["date"], previous)

        self.launch("NRD", today, "A", {"901@3001": 3})
        self.assertEqual(rain.production_rain_board("NRD", now=NOW)["reference"]["shift"], "A")
        next_day, _ = shift_period("2026-12-11", "A")
        self.assertEqual(rain.production_rain_board("NRD", now=next_day)["reference"]["label"], "11/12 TA")

    def test_blank_production_launch_preserves_measurements_and_accepts_explicit_zero(self):
        day = "2026-12-10"
        self.entry("NRD", day, 901, "3002")
        self.entry("NRD", day, 902, "3001")
        form = rain.production_rain_shift_form("NRD", day, "A", now=NOW)
        self.assertTrue(form["partial_entries"])
        self.assertEqual(self.launch("NRD", day, "A", {})["saved"], 0)
        self.assertEqual(rain.production_rain_shift_form("NRD", day, "A", now=NOW), form)

        self.assertEqual(self.launch("NRD", day, "A", {"901@3002": 0})["saved"], 1)
        updated = rain.production_rain_shift_form("NRD", day, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in updated["locations"]},
                         {"901@3002": 0, "902@3001": None})
        self.assertEqual(self.launch("NRD", day, "A", {"902@3001": 5})["saved"], 1)
        updated = rain.production_rain_shift_form("NRD", day, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in updated["locations"]},
                         {"901@3002": 0, "902@3001": 5})
        self.assertEqual(self.launch("NRD", day, "A", {}, now=NOW + 60)["saved"], 0)
        self.assertEqual(rain.production_rain_shift_form("NRD", day, "A", now=NOW + 60), updated)

    def test_correction_replaces_only_the_measurements_in_the_selected_unit_and_shift(self):
        previous, today = "2026-12-09", "2026-12-10"
        front = "901@3002"
        self.entry("NRD", previous, 901, "3002")
        self.entry("NRD", today, 901, "3002")
        self.entry("PPT", today, 901, "3002")
        save_rain_point({"unit": "NRD", "name": "Base 01"}, self.admin["id"])
        point = f"point:{list_rain_points('NRD', self.admin['id'])[0]['id']}"
        self.launch("NRD", previous, "A", {front: 4})
        self.launch("NRD", today, "A", {front: 10, point: 8})
        self.launch("NRD", today, "B", {front: 5, point: 7})
        self.launch("PPT", today, "A", {front: 16})

        def measurements():
            with storage.connection() as conn:
                return {tuple(row[0:4]): tuple(row[4:]) for row in conn.execute(
                    "SELECT unit_code, work_date, shift, location_key, rowid, volume_mm FROM production_rain_records"
                )}

        before = measurements()
        form = rain.production_rain_shift_form("NRD", today, "A", now=NOW)
        correction = {"unit": "NRD", "date": today, "shift": "A", "volumes": {front: 3, point: 0}, "revision": form["revision"]}
        rain.save_production_rain_shift(correction, self.admin["id"], now=NOW)
        for key, volume in correction["volumes"].items():
            slot = ("NRD", today, "A", key)
            before[slot] = (before[slot][0], volume)
        self.assertEqual(measurements(), before)
        with self.assertRaisesRegex(ValueError, "lançamentos ou setores deste turno mudaram"):
            rain.save_production_rain_shift({**correction, "volumes": {front: 10, point: 8}}, self.admin["id"], now=NOW)
        self.assertEqual(measurements(), before)

    def test_fixed_point_uses_own_measurements_and_keeps_history_after_deactivation(self):
        self.entry("NRD", "2026-12-10", 901, "3002")
        self.entry("NRD", "2026-12-09", 901, "3002")
        point_data = {"unit": "NRD", "name": "Recalque 02", "kind": "Recalque",
                      "farm": "Fazenda Mosquito"}
        save_rain_point(point_data, self.admin["id"])
        point = list_rain_points("NRD", self.admin["id"])[0]
        self.assertNotIn("sector", point)
        # Bases já criadas com o campo antigo continuam medindo pelo próprio ponto.
        with storage.connection() as conn:
            conn.execute("UPDATE production_rain_points SET sector='3002' WHERE id=?", (point["id"],))
        key = f"point:{point['id']}"
        self.launch("NRD", "2026-12-09", "A", {"901@3002": 5, key: 20})
        payload = {"unit": "NRD", "date": "2026-12-10", "shift": "A", "group": "900",
                   "volumes": {"901@3002": 3, key: 9}}
        rain.save_production_rain_shift(payload, self.admin["id"], now=NOW)
        rain.save_production_rain_shift({**payload, "volumes": {"901@3002": 4}}, self.admin["id"], now=NOW)
        board = rain.production_rain_board("NRD", "2026-12-10", "A", now=NOW)["unit"]
        front, fixed = board["locations"]
        self.assertEqual((front["values"], front["accumulated"]), ([4], 5))
        self.assertEqual((fixed["key"], fixed["point_type"], fixed["values"], fixed["accumulated"]),
                         (key, "Recalque", [9], 20))
        self.assertEqual(fixed["sector"], "")
        self.assertFalse(board["inconsistencies"])
        form = rain.production_rain_shift_form("NRD", "2026-12-10", "B", now=NOW)
        self.assertIsNone(form["locations"][-1]["sector_volume"])
        self.assertEqual(form["locations"][-1]["sector"], "")
        self.assertTrue(rain.production_rain_shift_form("PPT", now=NOW)["off_season"])

        save_rain_point({**point_data, "id": point["id"], "version": point["version"], "is_active": False},
                        self.admin["id"])
        with self.assertRaisesRegex(ValueError, "foi alterado"):
            save_rain_point({**point_data, "id": point["id"], "version": point["version"]}, self.admin["id"])
        form = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        self.assertEqual([item["key"] for item in form["locations"]], ["901@3002"])
        report = rain.production_rain_report("2026-12-10", "A", units=("NRD",), now=NOW)
        self.assertEqual(report["units"][0]["locations"][-1]["values"], [9])
        report = rain.production_rain_report("2026-12-09", "A", units=("NRD",), now=NOW)
        self.assertEqual(report["units"][0]["locations"][-1]["values"], [20])

    def test_locations_come_from_the_day_entries_one_per_front_and_sector(self):
        self.entry("NRD", "2026-12-10", 902, "3002")
        self.entry("NRD", "2026-12-10", 902, "3001")
        self.entry("NRD", "2026-12-10", 901, "3002")
        self.entry("NRD", "2026-12-08", 903, "4")       # sem lançamento hoje: o mais recente em 3 dias
        self.entry("NRD", "2026-12-06", 903, "9999")
        self.entry("NRD", "2026-12-05", 901, "4")       # fora dos 3 dias
        self.entry("NRD", "2026-12-10", 904, "4")       # frente inativa
        self.entry("NRD", "2026-12-10", 901, "")        # sem setor
        form = rain.production_rain_shift_form("NRD", now=NOW)
        self.assertEqual([(item["label"], item["sector"], item["farm"]) for item in form["locations"]], [
            ("Cobrição", "3001", "FAZENDA MOSQUITO"), ("Cobrição", "3002", "FAZENDA MOSQUITO"),
            ("Colheita Muda", "4", "IZAURA"), ("Preparo de solo", "3002", "FAZENDA MOSQUITO"),
        ])
        self.assertFalse(any(item["is_mill"] for item in form["locations"]))  # sem Usina na Produção
        self.assertTrue(rain.production_rain_shift_form("PST", now=NOW)["off_season"])
        report = rain.production_rain_report(now=NOW, units=("NRD", "PST"))
        self.assertEqual([unit["code"] for unit in report["units"]], ["NRD", "PST"])
        self.assertEqual((report["units"][1]["off_season"], report["units"][1]["empty_title"]), (True, "SEM FRENTES"))

    def test_divergent_volumes_are_saved_and_accumulated_per_front(self):
        self.entry("NRD", "2026-12-09", 902, "3002")
        self.entry("NRD", "2026-12-09", 901, "3002")
        self.entry("NRD", "2026-12-09", 902, "3001")
        self.launch("NRD", "2026-12-09", "A", {"902@3002": 5, "901@3002": 5, "902@3001": 2})
        saved = self.launch("NRD", "2026-12-09", "B", {"902@3002": 4, "901@3002": 7, "902@3001": 0})
        self.assertEqual([item["volume"] for item in saved["warnings"][0]["items"]], [4, 7])
        for front, sector in ((902, "3002"), (901, "3002"), (902, "3001")):
            self.entry("NRD", "2026-12-10", front, sector)
        unit = rain.production_rain_board("NRD", "2026-12-10", "A", now=NOW)["unit"]
        report = rain.production_rain_report("2026-12-10", "A", now=NOW, units=("NRD",))["units"][0]
        for locations in (unit["locations"], report["locations"]):
            rows = {item["key"]: item["accumulated"] for item in locations}
            self.assertEqual(rows, {"902@3002": 9, "901@3002": 12, "902@3001": 2})
        self.assertEqual(len(unit["inconsistencies"]), 1)
        issue = unit["inconsistencies"][0]
        self.assertEqual((issue["sector"], issue["label"]), ("3002", "09/12 TB"))
        self.assertEqual(issue["items"], [{"label": "Cobrição", "volume": 4.0}, {"label": "Preparo de solo", "volume": 7.0}])
        # Uma frente sem medição própria herda apenas o turno que tem uma referência comum.
        self.entry("NRD", "2026-12-09", 903, "3002")
        previous = rain.production_rain_board("NRD", "2026-12-09", "B", now=NOW)["unit"]["locations"]
        self.assertEqual(next(item["values"] for item in previous if item["key"] == "903@3002"), [5, None])
        form = rain.production_rain_shift_form("NRD", "2026-12-09", "B", now=NOW)
        self.assertIsNone(next(item["sector_volume"] for item in form["locations"] if item["key"] == "903@3002"))
        # Relançar o turno substitui os volumes e a inconsistência some.
        self.launch("NRD", "2026-12-09", "B", {"902@3002": 7, "901@3002": 7, "902@3001": 0, "903@3002": 7})
        self.assertEqual(rain.production_rain_board("NRD", "2026-12-10", "A", now=NOW)["unit"]["inconsistencies"], [])
        # A Chuva CTT não enxerga os dados da Produção (tabelas separadas).
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM field_rain_records").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_rain_records").fetchone()[0], 7)

    def test_sector_warnings_compare_only_readings_in_the_same_day_and_turn(self):
        previous, today = "2026-12-09", "2026-12-10"
        for day in (previous, today):
            self.entry("NRD", day, 901, "3002")
            self.entry("NRD", day, 902, "3002")
        for day, letter, volume in ((previous, "A", 18), (today, "A", 8), (today, "B", 3)):
            result = self.launch("NRD", day, letter, {"901@3002": volume, "902@3002": volume})
            self.assertEqual(result["warnings"], [])
        board = rain.production_rain_board("NRD", today, "B", now=NOW)["unit"]
        self.assertEqual(board["inconsistencies"], [])
        self.assertEqual({item["key"]: item["values"] for item in board["locations"]},
                         {"901@3002": [8, 3], "902@3002": [8, 3]})

        correction = self.launch("NRD", today, "A", {"902@3002": 10})
        issue, = correction["warnings"]
        self.assertEqual((issue["date"], issue["shift"], issue["sector"]), (today, "A", "3002"))
        self.assertEqual(issue["location_keys"], ["901@3002", "902@3002"])
        confirmed = self.launch("NRD", today, "B", {"901@3002": 3})
        self.assertEqual(confirmed["warnings"], [])
        board = rain.production_rain_board("NRD", today, "B", now=NOW)["unit"]
        self.assertEqual(board["inconsistencies"], [issue])

    def test_ms_uses_one_reading_per_section_across_sectors_and_groups(self):
        previous, today = "2026-12-09", "2026-12-10"
        with storage.connection() as conn:
            for front_id in (901, 902):
                conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (?, 'PST')", (front_id,))
            conn.execute("INSERT INTO production_groups(id,name,created_at,updated_at) VALUES (901,'Grupo B',?,?)", (NOW, NOW))
            conn.execute("UPDATE production_service_fronts SET group_id=901 WHERE id=901")
            conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (901, 'RBR')")
        db.save_sector_base_item("67742", "10", "FAZENDA CAPAO ALTO", self.admin["id"])
        db.save_sector_base_item("67742", "11", "FAZENDA CAPAO BAIXO", self.admin["id"])
        db.save_sector_base_item("67743", "10", "FAZENDA SANTA CLARA", self.admin["id"])
        base_row = {"service_front_id": 902, "status": "EM ATIVIDADE"}
        rows = [{**base_row, "sector": sector, "section": section}
                for section, sector in (("67742", "10"), ("67742", "11"), ("67743", "10"))]
        save_items_sheet(self.admin["id"], {"unit_code": "PST", "work_date": previous, "rows": rows})
        save_items_sheet(self.admin["id"], {"unit_code": "PST", "work_date": today, "rows": [rows[0]]})
        self.entry("PST", previous, 901, "10", "67742")
        self.entry("PST", today, 901, "10", "67742")
        self.entry("PST", today, 901, "99", "")  # lançamento antigo sem seção
        self.entry("RBR", previous, 901, "10", "67742")
        form = rain.production_rain_shift_form("PST", now=NOW)
        self.assertEqual(form["area_label"], "Seção / Setor")
        self.assertEqual({item["key"]: (item["sector"], item["farm"]) for item in form["locations"]}, {
            "902@10/67742": ("67742/10", "FAZENDA CAPAO ALTO"),
            "902@11/67742": ("67742/11", "FAZENDA CAPAO BAIXO"),
            "902@10/67743": ("67743/10", "FAZENDA SANTA CLARA"),
            "901@10/67742": ("67742/10", "FAZENDA CAPAO ALTO"),
        })
        self.assertEqual({item["key"]: item["section_lock"] for item in form["locations"]}, {
            "902@10/67742": "67742", "902@11/67742": "67742", "902@10/67743": "67743", "901@10/67742": "67742",
        })
        old = {"902@10/67742": 4, "902@11/67742": 9, "902@10/67743": 7, "901@10/67742": 6}
        with storage.connection() as conn:
            conn.executemany(
                """INSERT INTO production_rain_records
                   (unit_code,work_date,shift,location_key,sector,volume_mm,updated_by,updated_at)
                   VALUES ('PST',?,'A',?,?,?,?,?)""",
                ((previous, key, key.split("@")[1], volume, self.admin["id"], NOW) for key, volume in old.items()),
            )
        form = rain.production_rain_shift_form("PST", previous, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in form["locations"]}, old)

        self.launch("PST", previous, "B", {"902@11/67742": 3})
        self.launch("RBR", previous, "A", {"901@10/67742": 8})
        with self.assertRaisesRegex(ValueError, "um único volume de chuva para a seção 67742"):
            self.launch("PST", previous, "A", {"902@10/67742": 4, "902@11/67742": 2})
        correction = {"unit": "PST", "date": previous, "shift": "A", "group": "901",
                      "volumes": {"901@10/67742": 2}, "revision": form["revision"]}
        saved = rain.save_production_rain_shift(correction, self.admin["id"], now=NOW)
        self.assertEqual(saved["warnings"], [])
        with self.assertRaisesRegex(ValueError, "lançamentos ou setores deste turno mudaram"):
            rain.save_production_rain_shift(correction, self.admin["id"], now=NOW)
        corrected = rain.production_rain_shift_form("PST", previous, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in corrected["locations"]},
                         {**dict.fromkeys(old, 2), "902@10/67743": 7})

        self.launch("PST", today, "A", {"902@11/67742": 6, "902@10/67742": 6})
        unit = rain.production_rain_board("PST", now=NOW)["unit"]
        report = rain.production_rain_report(now=NOW, units=("PST",))["units"][0]
        self.assertEqual(unit["area_label"], "Seção / Setor")
        self.assertEqual(unit["inconsistencies"], [])
        for locations in (unit["locations"], report["locations"]):
            self.assertEqual({item["key"]: (item["accumulated"], item["values"]) for item in locations}, {
                "902@10/67742": (5, [6]), "902@11/67742": (5, [6]),
                "902@10/67743": (7, [None]), "901@10/67742": (5, [6]),
            })
        with storage.connection() as conn:
            measurements = {tuple(row[:4]): row[4] for row in conn.execute(
                "SELECT unit_code,work_date,shift,location_key,volume_mm FROM production_rain_records")}
        self.assertEqual(measurements, {
            **{("PST", previous, "A", key): mm for key, mm in old.items()},
            ("PST", previous, "A", "section:67742"): 2,
            ("PST", previous, "B", "section:67742"): 3,
            ("PST", today, "A", "section:67742"): 6,
            ("RBR", previous, "A", "section:67742"): 8,
        })
        self.entry("PST", today, 901, "12", "67742")
        moved = rain.production_rain_board("PST", now=NOW)["unit"]["locations"]
        new_sector = next(item for item in moved if item["key"] == "901@12/67742")
        self.assertEqual((new_sector["accumulated"], new_sector["values"]), (0, [6]))
        # Polo SP continua por setor.
        self.assertEqual(rain.production_rain_shift_form("NRD", now=NOW)["area_label"], "Setor")

    def test_ms_move_uses_the_history_of_the_destination_sector_in_the_same_section(self):
        from backend.models import production

        previous, today = "2026-12-09", "2026-12-10"
        with storage.connection() as conn:
            conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (901,'PST')")
        position = {"unit_code": "PST", "work_date": previous, "service_front_id": 901,
                    "sector": "10", "section": "67742", "status": "EM ATIVIDADE"}
        item = production.save_my_item(self.admin["id"], position)
        self.launch("PST", previous, "A", {"901@10/67742": 8})
        production.save_my_item(self.admin["id"], {**position, "sector": "11"}, item_id=item["id"])
        self.launch("PST", previous, "B", {"901@11/67742": 3})
        historical = rain.production_rain_shift_form("PST", previous, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in historical["locations"]},
                         {"901@10/67742": 8, "901@11/67742": 8})
        self.assertEqual([(item["key"], item["sector"]) for item in historical["current_fronts"]],
                         [("901@11/67742", "67742/11")])
        historical_by_key = {item["key"]: item for item in historical["locations"]}
        self.assertTrue(historical_by_key["901@10/67742"]["recorded_position"])
        # Corrigir o turno A depois da troca não inclui o setor 11 no acumulado daquele turno.
        self.launch("PST", previous, "A", {"901@10/67742": 9, "901@11/67742": 9})

        historical_board = rain.production_rain_board("PST", previous, "B", now=NOW)["unit"]
        historical_report = rain.production_rain_report(previous, "B", now=NOW, units=("PST",))["units"][0]
        for result in (historical_board, historical_report):
            self.assertEqual({row["sector"]: row["values"] for row in result["locations"]},
                             {"67742/10": [9, None], "67742/11": [9, 3]})

        for sector, accumulated, previous_turns in (("11", 3, [None, 3, None]), ("10", 9, [9, None, None]),
                                                    ("12", 0, [None, None, None])):
            with self.subTest(sector=sector):
                production.save_my_item(self.admin["id"], {**position, "work_date": today, "sector": sector},
                                        item_id=item["id"])
                board = rain.production_rain_board("PST", today, "A", now=NOW)["unit"]
                report = rain.production_rain_report(today, "A", now=NOW, units=("PST",))["units"][0]
                for result in (board, report):
                    self.assertEqual(len(result["locations"]), 1)
                    location = result["locations"][0]
                    self.assertEqual(location["sector"], f"67742/{sector}")
                    self.assertEqual(location["accumulated"], accumulated)
                    self.assertEqual(location["window_values"][-4:-1], previous_turns)

    def test_ms_section_reading_saved_before_sector_tracking_uses_known_historical_position(self):
        previous, today = "2026-12-09", "2026-12-10"
        with storage.connection() as conn:
            conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (901,'PST')")
            conn.execute(
                """INSERT INTO production_rain_records
                   (unit_code,work_date,shift,location_key,sector,volume_mm,updated_by,updated_at)
                   VALUES ('PST',?,'A','section:67742','67742',8,?,?)""",
                (previous, self.admin["id"], NOW),
            )
        self.entry("PST", previous, 901, "10", "67742")
        self.entry("PST", today, 901, "11", "67742")
        with storage.connection() as conn:
            conn.execute("UPDATE production_daily_entries SET updated_at=? WHERE work_date=? AND unit_code='PST'",
                         (NOW - 1, previous))
        board = rain.production_rain_board("PST", today, "A", now=NOW)["unit"]["locations"]
        self.assertEqual({location["sector"]: location["accumulated"] for location in board}, {"67742/11": 0})
        self.entry("PST", today, 901, "10", "67742")
        board = rain.production_rain_board("PST", today, "A", now=NOW)["unit"]["locations"]
        self.assertEqual({location["sector"]: location["accumulated"] for location in board},
                         {"67742/10": 8, "67742/11": 0})

    def test_each_group_launches_its_own_fronts(self):
        # Cobrição passa para outro grupo: dois grupos no setor 3002 e um só no 3001.
        now = int(time.time())
        with storage.connection() as conn:
            conn.execute("INSERT INTO production_groups(id,name,position,created_at,updated_at) VALUES (901,'Grupo B',5,?,?)", (now, now))
            conn.execute("UPDATE production_service_fronts SET group_id=901 WHERE id=902")
        self.entry("NRD", "2026-12-10", 901, "3002")
        self.entry("NRD", "2026-12-10", 902, "3002")
        self.entry("NRD", "2026-12-10", 902, "3001")
        form = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        names = [group["name"] for group in form["groups"]]
        self.assertTrue({"Grupo Teste Chuva", "Grupo B"} <= set(names))
        self.assertEqual({item["key"]: item["group"] for item in form["locations"]},
                         {"901@3002": 900, "902@3001": 901, "902@3002": 901})
        # Situação da frente: a do lançamento de Frentes e serviços.
        self.assertEqual(rain.production_rain_board("NRD", now=NOW)["unit"]["locations"][0]["status"]["group"], "active")
        save = lambda group, volumes: rain.save_production_rain_shift(
            {"unit": "NRD", "date": "2026-12-10", "shift": "A", "group": group, "volumes": volumes}, self.admin["id"], now=NOW)
        # Grupo B lança só as frentes dele (sem exigir as do outro grupo).
        self.assertEqual(save("901", {"902@3002": 6, "902@3001": 2})["saved"], 2)
        with self.assertRaisesRegex(ValueError, "Preparo de solo não é do grupo selecionado"):
            save("901", {"902@3002": 6, "902@3001": 2, "901@3002": 6})
        # O outro grupo recebe a sugestão e pode salvar outro volume com aviso.
        form = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        preparo = next(item for item in form["locations"] if item["key"] == "901@3002")
        self.assertEqual((preparo["volume"], preparo["sector_volume"]), (None, 6))
        saved = save("900", {"901@3002": 9})
        self.assertEqual([item["volume"] for item in saved["warnings"][0]["items"]], [6, 9])
        # Os lançamentos dos dois grupos convivem no turno.
        with storage.connection() as conn:
            self.assertEqual(dict(conn.execute("SELECT location_key, volume_mm FROM production_rain_records WHERE shift='A'")),
                             {"901@3002": 9, "902@3001": 2, "902@3002": 6})
        with self.assertRaisesRegex(ValueError, "Grupo inválido"):
            save("x", {"901@3002": 6})

    def test_removed_front_leaves_the_rain_but_its_records_stay(self):
        now = int(time.time())
        with storage.connection() as conn:
            item = conn.execute("""INSERT INTO production_user_items(owner_user_id,unit_code,service_front_id,position,is_active,created_at,updated_at)
                                   VALUES (?,?,?,0,1,?,?)""", (self.admin["id"], "NRD", 902, now, now)).lastrowid
        self.entry("NRD", "2026-12-10", 901, "3002")
        self.entry("NRD", "2026-12-09", 901, "3002")
        self.entry("NRD", "2026-12-10", 902, "3001")
        self.entry("NRD", "2026-12-09", 902, "3001")
        with storage.connection() as conn:
            conn.execute("UPDATE production_daily_entries SET user_item_id=? WHERE service_front_id=902", (item,))
        self.launch("NRD", "2026-12-09", "C", {"901@3002": 4, "902@3001": 7})
        # Cobrição é removida em Frentes e serviços (item desativado).
        with storage.connection() as conn:
            conn.execute("UPDATE production_user_items SET is_active=0 WHERE id=?", (item,))
        form = rain.production_rain_shift_form("NRD", "2026-12-09", "C", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in form["locations"]}, {"901@3002": 4, "902@3001": 7})
        board = rain.production_rain_board("NRD", "2026-12-10", "A", now=NOW)["unit"]
        self.assertEqual([item["key"] for item in board["locations"]], ["901@3002"])
        # A frente pode ser corrigida no dia anterior, e um envio parcial preserva as demais medições.
        self.launch("NRD", "2026-12-09", "C", {"901@3002": 5})
        with storage.connection() as conn:
            self.assertEqual(sorted(tuple(row) for row in conn.execute(
                "SELECT location_key, volume_mm FROM production_rain_records WHERE shift='C'")), [("901@3002", 5.0), ("902@3001", 7.0)])
        self.launch("NRD", "2026-12-09", "C", {"902@3001": 8})
        previous = rain.production_rain_report("2026-12-09", "C", units=("NRD",), now=NOW)["units"][0]
        self.assertEqual({item["key"]: item["values"][-1] for item in previous["locations"]},
                         {"901@3002": 5, "902@3001": 8})

    def test_rain_launched_when_adding_a_front(self):
        from backend.models import production
        index = field_rain.current_shift_index(time.time())
        today, shift = field_rain.shift_from_index(index)
        def context():
            return rain.production_rain_shift_form("NRD")["rain_context"]

        def add(front_id, sectors, work_date=today):
            return production.save_my_items(self.admin["id"], {
                "unit_code": "NRD", "service_front_id": front_id, "work_date": work_date,
                "sectors": sectors, "rain_context": context(),
            })
        # Em branco: não lança chuva; com valor: grava no turno atual, no setor da frente.
        add(901, [{"sector": "3002", "status": "EM ATIVIDADE", "rain": 6}, {"sector": "3001", "status": "EM ATIVIDADE"}])
        with storage.connection() as conn:
            rows = [tuple(row) for row in conn.execute(
                "SELECT work_date, shift, location_key, sector, volume_mm FROM production_rain_records")]
        self.assertEqual(rows, [(today, shift, "901@3002", "3002", 6.0)])
        add(902, [{"sector": "3002", "status": "EM ATIVIDADE", "rain": 9}])
        self.assertEqual({item["key"]: item["volume"] for item in rain.production_rain_shift_form("NRD")["locations"]},
                         {"901@3001": None, "901@3002": 6.0, "902@3002": 9.0})
        # Planilha ("Adicionar frente"): coluna Chuva opcional por linha, mesma regra.
        production.save_items_sheet(self.admin["id"], {"unit_code": "NRD", "work_date": today, "rain_context": context(), "rows": [
            {"service_front_id": 903, "sector": "4", "status": "EM ATIVIDADE", "rain": 2.5},
            {"service_front_id": 903, "sector": "3001", "status": "EM ATIVIDADE"}]})
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT volume_mm FROM production_rain_records WHERE location_key='903@4'").fetchone()[0], 2.5)
            self.assertIsNone(conn.execute("SELECT 1 FROM production_rain_records WHERE location_key='903@3001'").fetchone())
        production.save_items_sheet(self.admin["id"], {"unit_code": "NRD", "work_date": today, "rain_context": context(), "rows": [
            {"service_front_id": 903, "sector": "3002", "status": "EM ATIVIDADE", "rain": 1}]})
        unit = rain.production_rain_board("NRD")["unit"]
        self.assertEqual(sorted(item["volume"] for item in unit["inconsistencies"][0]["items"]), [1, 6, 9])
        # Só no dia do turno atual.
        with self.assertRaisesRegex(ValueError, "dia do turno atual"):
            add(903, [{"sector": "4", "status": "EM ATIVIDADE", "rain": 1}], work_date="2026-01-02")

    def test_ms_front_entry_and_sheet_share_a_section_reading(self):
        from backend.models import production

        today, shift = field_rain.shift_from_index(field_rain.current_shift_index(time.time()))
        with storage.connection() as conn:
            for front in (901, 902):
                conn.execute("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (?, 'PST')", (front,))
        def add_rows(rows):
            return production.save_items_sheet(self.admin["id"], {
                "unit_code": "PST", "work_date": today, "rows": rows,
                "rain_context": rain.production_rain_shift_form("PST")["rain_context"],
            })
        first = {"service_front_id": 901, "sector": "10", "section": "67742", "status": "EM ATIVIDADE", "rain": 8}
        second = {**first, "service_front_id": 902, "sector": "11", "rain": 9}
        with self.assertRaisesRegex(ValueError, "um único volume de chuva para a seção 67742"):
            add_rows([first, second])
        self.assertTrue(rain.production_rain_shift_form("PST", today, shift)["off_season"])
        add_rows([first, {**second, "rain": 8}])
        production.save_my_items(
            self.admin["id"], {"unit_code": "PST", "service_front_id": 901, "work_date": today,
                               "rain_context": rain.production_rain_shift_form("PST")["rain_context"],
                               "sectors": [{**first, "rain": 0}]})
        form = rain.production_rain_shift_form("PST", today, shift)
        self.assertEqual({item["key"]: item["volume"] for item in form["locations"]},
                         {"901@10/67742": 0, "902@11/67742": 0})
        with storage.connection() as conn:
            self.assertEqual([tuple(row) for row in conn.execute(
                "SELECT location_key,volume_mm FROM production_rain_records")], [("section:67742", 0)])

    def test_stale_sheet_cannot_replace_popup_rain_or_partially_save_fronts(self):
        day, shift = field_rain.shift_from_index(field_rain.current_shift_index(NOW))
        actor = self.admin["id"]
        row = {"service_front_id": 901, "sector": "3002", "status": "EM ATIVIDADE", "rain": 3}
        unit = {"unit_code": "NRD", "work_date": day}
        with patch("backend.models.production.entries.time.time", return_value=NOW):
            initial = rain.production_rain_shift_form("NRD", day, shift, now=NOW)["rain_context"]
            first = save_items_sheet(actor, {**unit, "rows": [row], "rain_context": initial})
            item_id = first["item_ids"][0]
            old_draft = {**unit, "rows": [{**row, "id": item_id, "observation": "rascunho antigo"},
                                         {**row, "service_front_id": 902, "rain": 5}],
                         "expected_revisions": first["revisions"], "rain_context": first["rain_context"]}
            form = rain.production_rain_shift_form("NRD", day, shift, now=NOW)
            rain.save_production_rain_shift({"unit": "NRD", "date": day, "shift": shift,
                                             "revision": form["revision"], "volumes": {"901@3002": 10}}, actor, now=NOW)
            with self.assertRaisesRegex(ProductionItemConflict, "A chuva ou o turno mudou"):
                save_items_sheet(actor, old_draft)
            with storage.connection() as conn:
                positions = [tuple(entry) for entry in conn.execute(
                    "SELECT service_front_id, observation FROM production_daily_entries")]
                self.assertEqual(positions, [(901, "")])
                self.assertEqual(conn.execute("SELECT volume_mm FROM production_rain_records").fetchone()[0], 10)

            fresh = rain.production_rain_shift_form("NRD", day, shift, now=NOW)["rain_context"]
            result = save_items_sheet(actor, {**old_draft, "rain_context": fresh})
            current = rain.production_rain_shift_form("NRD", day, shift, now=NOW)
            self.assertEqual(result["rain_context"], current["rain_context"])
            self.assertEqual({item["key"]: item["volume"] for item in current["locations"]},
                             {"901@3002": 3, "902@3002": 5})

    def test_sheet_snapshot_is_bound_to_unit_date_and_turn_even_without_rain(self):
        day, tomorrow = "2026-12-10", "2026-12-11"
        first_a, first_b = (shift_period(day, shift)[0] for shift in ("A", "B"))
        midnight = shift_period(tomorrow, "A")[0]
        row = {"service_front_id": 901, "sector": "3002", "status": "EM ATIVIDADE", "rain": 0}
        cases = (
            ("troca de turno", "NRD", first_a, "NRD", day, first_b),
            ("troca de dia", "NRD", midnight - 1, "NRD", tomorrow, midnight),
            ("troca de unidade", "PPT", first_b, "NRD", day, first_b),
            ("tela sem revisão", None, first_b, "NRD", day, first_b),
        )
        for label, old_unit, old_time, unit, work_date, now in cases:
            with self.subTest(label=label), patch("backend.models.production.entries.time.time", return_value=now):
                context = rain.production_rain_shift_form(old_unit, now=old_time)["rain_context"] if old_unit else None
                with self.assertRaisesRegex(ProductionItemConflict, "A chuva ou o turno mudou"):
                    save_items_sheet(self.admin["id"], {"unit_code": unit, "work_date": work_date,
                                                       "rows": [row], "rain_context": context})
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_rain_records").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_daily_entries").fetchone()[0], 0)

    def test_rain_popup_revision_cannot_be_reused_in_another_empty_turn(self):
        day = "2026-12-10"
        self.entry("NRD", day, 901, "3002")
        form_a = rain.production_rain_shift_form("NRD", day, "A", now=NOW)
        form_b = rain.production_rain_shift_form("NRD", day, "B", now=NOW)
        self.assertNotEqual(form_a["revision"], form_b["revision"])
        payload = {"unit": "NRD", "date": day, "shift": "B", "volumes": {"901@3002": 12}}
        with self.assertRaisesRegex(ValueError, "lançamentos ou setores deste turno mudaram"):
            rain.save_production_rain_shift({**payload, "revision": form_a["revision"]}, self.admin["id"], now=NOW)
        self.assertEqual(rain.production_rain_shift_form("NRD", day, "B", now=NOW), form_b)
        self.assertEqual(rain.save_production_rain_shift(
            {**payload, "revision": form_b["revision"]}, self.admin["id"], now=NOW)["saved"], 1)
        self.assertFalse(rain.production_rain_shift_form("NRD", day, "A", now=NOW)["launched"])

    def test_two_simultaneous_sheet_saves_can_use_the_same_rain_snapshot_only_once(self):
        day, _ = field_rain.shift_from_index(field_rain.current_shift_index(NOW))
        context = rain.production_rain_shift_form("NRD", now=NOW)["rain_context"]
        barrier = Barrier(2)

        def save(front_and_volume):
            front, volume = front_and_volume
            barrier.wait(timeout=10)
            try:
                save_items_sheet(self.admin["id"], {
                    "unit_code": "NRD", "work_date": day, "rain_context": context,
                    "rows": [{"service_front_id": front, "sector": "3002", "status": "EM ATIVIDADE", "rain": volume}],
                })
                return front, volume
            except ProductionItemConflict:
                return None

        with patch("backend.models.production.entries.time.time", return_value=NOW), ThreadPoolExecutor(2) as pool:
            saved = [result for result in pool.map(save, ((901, 0), (902, 7))) if result is not None]
        self.assertEqual(len(saved), 1)
        front, volume = saved[0]
        form = rain.production_rain_shift_form("NRD", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in form["locations"]}, {f"{front}@3002": volume})

    def test_removing_front_filters_its_legacy_entries_only_in_the_selected_unit(self):
        from backend.models import production

        self.entry("NRD", "2026-12-09", 901, "4")  # Lançamento antigo sem vínculo.
        add = lambda unit, sectors: production.save_my_items(
            self.admin["id"], {"unit_code": unit, "service_front_id": 901, "work_date": "2026-12-10",
                               "sectors": [{"sector": sector, "status": "EM ATIVIDADE"} for sector in sectors]})
        nrd_items = add("NRD", ["3001", "3002"])
        add("PPT", ["4"])
        self.launch("NRD", "2026-12-10", "A", {"901@3001": 3, "901@3002": 5})
        self.launch("PPT", "2026-12-10", "A", {"901@4": 7})
        nrd_form = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        self.assertEqual({item["key"] for item in nrd_form["locations"]}, {"901@3001", "901@3002"})

        production.remove_my_item(self.admin["id"], nrd_items[0]["id"], entire_front=True,
                                  expected_ids=[item["id"] for item in nrd_items])
        nrd = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        ppt = rain.production_rain_shift_form("PPT", "2026-12-10", "A", now=NOW)
        self.assertEqual(nrd["locations"], [])
        self.assertEqual([(item["key"], item["volume"]) for item in ppt["locations"]], [("901@4", 7)])
        self.assertEqual(rain.production_rain_board("NRD", now=NOW)["unit"]["locations"], [])
        with self.assertRaisesRegex(ValueError, "mudaram"):
            rain.save_production_rain_shift({
                "unit": "NRD", "date": "2026-12-10", "shift": "A", "revision": nrd_form["revision"],
                "volumes": {"901@3001": 0, "901@3002": 0},
            }, self.admin["id"], now=NOW)
        with storage.connection() as conn:
            volumes = [tuple(row) for row in conn.execute(
                "SELECT unit_code, volume_mm FROM production_rain_records ORDER BY unit_code, location_key")]
        self.assertEqual(volumes, [("NRD", 3), ("NRD", 5), ("PPT", 7)])

    def test_historical_form_uses_the_front_and_sector_from_the_selected_day(self):
        from backend.models import production

        payload = {"unit_code": "NRD", "service_front_id": 901, "work_date": "2026-12-09",
                   "sector": "3001", "status": "EM ATIVIDADE"}
        previous = production.save_my_item(self.admin["id"], payload)
        production.save_my_item(self.admin["id"], {**payload, "work_date": "2026-12-10", "service_front_id": 902, "sector": "3002"},
                                item_id=previous["id"])
        form = rain.production_rain_shift_form("NRD", "2026-12-10", "A", now=NOW)
        self.assertEqual([item["key"] for item in form["locations"]], ["902@3002"])
        previous = rain.production_rain_shift_form("NRD", "2026-12-09", "A", now=NOW)
        self.assertEqual({item["key"] for item in previous["locations"]}, {"901@3001", "902@3002"})
        self.assertEqual([item["key"] for item in previous["current_fronts"]], ["902@3002"])
        self.launch("NRD", "2026-12-09", "A", {"901@3001": 12})
        # Mesmo que o lançamento operacional daquele dia seja corrigido, a chuva original é editável.
        with storage.connection() as conn:
            conn.execute("UPDATE production_daily_entries SET sector='4' WHERE work_date='2026-12-09' AND unit_code='NRD'")
        previous = rain.production_rain_shift_form("NRD", "2026-12-09", "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in previous["locations"]},
                         {"901@3001": 12, "901@4": None, "902@3002": None})

    def test_nrd_can_enter_rain_for_current_sectors_on_a_day_without_positions(self):
        current, previous = "2026-12-10", "2026-12-09"
        self.entry("NRD", current, 902, "3001")
        self.entry("NRD", current, 902, "3002")
        self.entry("NRD", current, 901, "3002")
        today = {"902@3001": 5, "902@3002": 4, "901@3002": 7}
        self.launch("NRD", current, "A", today)
        form = rain.production_rain_shift_form("NRD", previous, "A", now=NOW)
        self.assertEqual({item["key"] for item in form["current_fronts"]}, set(today))
        self.assertEqual({item["key"]: item["volume"] for item in form["locations"]}, dict.fromkeys(today))

        rain.save_production_rain_shift({
            "unit": "NRD", "date": previous, "shift": "A", "volumes": {"902@3002": 12},
            "revision": form["revision"],
        }, self.admin["id"], now=NOW)
        previous_form = rain.production_rain_shift_form("NRD", previous, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in previous_form["locations"]},
                         {**dict.fromkeys(today), "902@3002": 12})
        historical = rain.production_rain_board("NRD", previous, "B", now=NOW)["unit"]
        self.assertFalse(historical["off_season"])
        self.assertEqual([(item["key"], item["in_position"], item["values"]) for item in historical["locations"]],
                         [("902@3002", False, [12, None])])
        report = rain.production_rain_report(previous, "B", units=("NRD",), now=NOW)["units"][0]
        self.assertEqual(next(item["values"] for item in report["locations"] if item["key"] == "902@3002"), [12, None])
        today_form = rain.production_rain_shift_form("NRD", current, "A", now=NOW)
        self.assertEqual({item["key"]: item["volume"] for item in today_form["locations"]}, today)
        board = rain.production_rain_board("NRD", current, "A", now=NOW)["unit"]
        self.assertEqual(next(item for item in board["locations"] if item["key"] == "902@3002")["accumulated"], 12)

    def test_ms_historical_popup_only_binds_current_sectors_that_are_launched(self):
        previous, today = "2026-12-09", "2026-12-10"
        with storage.connection() as conn:
            conn.executemany("INSERT INTO production_service_front_units(service_front_id,unit_code) VALUES (?,'PST')",
                             [(901,), (902,)])
        self.entry("PST", previous, 901, "10", "67742")
        self.entry("PST", today, 901, "11", "67742")
        self.entry("PST", today, 902, "12", "67742")
        form = rain.production_rain_shift_form("PST", previous, "A", now=NOW)
        self.assertEqual({row["key"] for row in form["current_fronts"]}, {"901@11/67742", "902@12/67742"})
        self.assertEqual({row["key"] for row in form["locations"]}, {"901@10/67742", "901@11/67742", "902@12/67742"})

        for shift, key, volume in (("A", "901@10/67742", 8), ("B", "901@11/67742", 5)):
            form = rain.production_rain_shift_form("PST", previous, shift, now=NOW)
            rain.save_production_rain_shift({"unit": "PST", "date": previous, "shift": shift,
                                             "revision": form["revision"], "volumes": {key: volume}},
                                            self.admin["id"], now=NOW)
        with storage.connection() as conn:
            positions = [tuple(row) for row in conn.execute(
                "SELECT shift,location_key FROM production_rain_section_locations ORDER BY shift,location_key"
            )]
        self.assertEqual(positions, [("A", "901@10/67742"), ("B", "901@10/67742"), ("B", "901@11/67742")])
        current = rain.production_rain_board("PST", today, "A", now=NOW)["unit"]
        self.assertEqual({row["key"]: row["accumulated"] for row in current["locations"]},
                         {"901@11/67742": 5, "902@12/67742": 0})

    def test_reference_filters_use_the_position_recorded_on_the_selected_day(self):
        earlier, previous, today = "2026-12-08", "2026-12-09", "2026-12-10"
        self.entry("NRD", earlier, 903, "4")
        self.entry("NRD", previous, 901, "3001")
        self.entry("NRD", today, 901, "3002")
        self.entry("NRD", today, 902, "3002")
        with storage.connection() as conn:
            conn.execute("UPDATE production_daily_entries SET group_name='Grupo Teste Chuva' WHERE work_date=?",
                         (previous,))
            conn.execute("INSERT INTO production_groups(id,name,created_at,updated_at) VALUES (901,'Outro Grupo',?,?)",
                         (NOW, NOW))
            conn.execute("UPDATE production_service_fronts SET name='Preparo atual',group_id=901 WHERE id=901")
        # Um volume retroativo pode existir fora da posição daquela data.
        self.launch("NRD", previous, "A", {"901@3001": 8, "902@3002": 12})

        historical = rain.production_rain_board("NRD", previous, "A", now=NOW)["unit"]
        self.assertTrue(historical["position_date_only"])
        self.assertEqual({item["key"]: (item["label"], item["group"], item["in_position"], item["values"])
                          for item in historical["locations"]},
                         {"901@3001": ("Preparo de solo", 900, True, [8]), "902@3002": ("Cobrição", 900, False, [12])})
        selected_today = rain.production_rain_board("NRD", today, "A", now=NOW)["unit"]
        self.assertEqual({item["key"] for item in selected_today["locations"]}, {"901@3002", "902@3002"})
        no_position = rain.production_rain_board("NRD", "2026-12-07", "A", now=NOW)["unit"]
        self.assertEqual(no_position["locations"], [])
        self.assertEqual(no_position["empty_title"], "SEM POSIÇÃO NO DIA")

        automatic = rain.production_rain_board("NRD", now=NOW)["unit"]
        self.assertNotIn("position_date_only", automatic)
        self.assertIn("903@4", {item["key"] for item in automatic["locations"]})
        report = rain.production_rain_report(previous, "A", units=("NRD",), now=NOW)["units"][0]
        self.assertEqual({item["key"] for item in report["locations"]}, {"901@3001", "902@3002", "903@4"})
        popup = rain.production_rain_shift_form("NRD", previous, "A", now=NOW)
        self.assertIn("901@3002", {item["key"] for item in popup["current_fronts"]})
        self.assertEqual(next(item["volume"] for item in popup["locations"] if item["key"] == "902@3002"), 12)

    def test_hidden_locations_in_launch_keep_existing_values(self):
        self.entry("NRD", "2026-12-10", 901, "3001")
        self.entry("NRD", "2026-12-10", 901, "4")
        self.entry("NRD", "2026-12-10", 902, "3002")
        self.entry("PPT", "2026-12-10", 901, "3002")
        self.launch("NRD", "2026-12-10", "A", {"901@3001": 3, "901@4": 4, "902@3002": 2})
        self.launch("PPT", "2026-12-10", "A", {"901@3002": 8})
        payload = {"unit": "NRD", "date": "2026-12-10", "shift": "A", "volumes": {"902@3002": 6}}
        with self.assertRaisesRegex(ValueError, "frentes ocultas mudaram"):
            rain.save_production_rain_shift({**payload, "excluded_locations": ["901@3002"]}, self.admin["id"], now=NOW)
        result = rain.save_production_rain_shift({**payload, "excluded_locations": ["901@3001", "901@4"]},
                                                self.admin["id"], now=NOW)
        self.assertEqual(result["saved"], 1)
        with storage.connection() as conn:
            records = [tuple(row) for row in conn.execute(
                "SELECT unit_code, location_key, volume_mm FROM production_rain_records ORDER BY unit_code, location_key")]
        self.assertEqual(records, [("NRD", "901@3001", 3), ("NRD", "901@4", 4), ("NRD", "902@3002", 6), ("PPT", "901@3002", 8)])

    def test_launch_validations(self):
        self.entry("NRD", "2026-12-10", 902, "3002")
        self.entry("NRD", "2026-12-10", 901, "3002")
        with self.assertRaisesRegex(ValueError, "não está nos lançamentos de Frentes e serviços de NRD"):
            self.launch("NRD", "2026-12-10", "A", {"902@3002": 1, "999@1": 1})
        with self.assertRaisesRegex(ValueError, "Usina não está nos lançamentos"):  # sem Usina na Produção
            self.launch("NRD", "2026-12-10", "A", {"USINA": 1})
        with self.assertRaisesRegex(ValueError, "não tem frentes lançadas"):
            self.launch("PST", "2026-12-10", "A", {"1@1": 1})
        self.assertEqual(self.launch("NRD", "2026-12-10", "A", {"902@3002": 3, "901@3002": 3})["saved"], 2)


class ProductionRainHttpTests(ProductionRainDatabase):
    def setUp(self):
        super().setUp()
        from backend.app import application
        self.application = application

    def request(self, path, *, user, method="GET", body=None, query=""):
        result = {}

        def start_response(status, headers):
            result["status"] = int(status.split()[0])

        payload = json.dumps(body or {}).encode() if method != "GET" else b""
        environ = {"REQUEST_METHOD": method, "PATH_INFO": path, "QUERY_STRING": query, "CONTENT_TYPE": "application/json",
                   "CONTENT_LENGTH": str(len(payload)), "wsgi.input": io.BytesIO(payload), "wsgi.url_scheme": "https",
                   "HTTP_HOST": "test.invalid", "REMOTE_ADDR": "127.0.0.1"}
        if user is not None:
            environ["HTTP_COOKIE"] = f"{config.SESSION_COOKIE}={db.create_session(user['id'])}"
        result["body"] = b"".join(self.application(environ, start_response)).decode("utf-8")
        return result

    def production_user(self, name, rain_access, units=("NRD",), *, fill=False):
        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["production_fronts"] = {"view": True, "edit": False}
        modules["production_catalog"] = {"view": True, "edit": False}
        modules["production_rain"] = rain_access
        production = {"enabled": True, "permissions": {"fill": fill, "configure": False},
                      "unit_permissions": {unit: {"view": True, "fill": fill, "summary": False} for unit in units}}
        return db.create_user(name, "Strong-password-42", role="analyst", module_access=modules, production_access=production)

    def test_rain_permission_applies_to_both_front_forms_and_preserves_ordinary_writes(self):
        day, letter = field_rain.shift_from_index(field_rain.current_shift_index())
        context = rain.production_rain_shift_form("NRD")["rain_context"]
        row = {"service_front_id": 901, "sector": "3002", "status": "EM ATIVIDADE", "rain": 4}
        sheet = "/api/production/my-items/sheet"
        batch = "/api/production/my-items/batch"
        unit = {"unit_code": "NRD", "work_date": day, "rain_context": context}
        for can_view in (False, True):
            with self.subTest(rain_view=can_view):
                analyst = self.production_user(f"Analista teste {can_view}", {"view": can_view, "edit": False}, fill=True)
                page = self.request("/producao", user=analyst, query="unit=NRD")
                self.assertEqual(page["status"], 200)
                self.assertNotIn("production-sheet-rain-col", page["body"])
                self.assertNotIn('data-sector-field="rain"', page["body"])
                self.assertEqual(self.request(sheet, user=analyst, method="POST", body={**unit, "rows": [row]})["status"], 403)
                self.assertEqual(self.request(batch, user=analyst, method="POST",
                                              body={**unit, "service_front_id": 901, "sectors": [row]})["status"], 403)
                with storage.connection() as conn:
                    self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_daily_entries").fetchone()[0], 0)
                    self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_rain_records").fetchone()[0], 0)

        ordinary = self.request(sheet, user=analyst, method="POST",
                                body={**unit, "rows": [{**row, "rain": "", "observation": "Anotação operacional"}]})
        self.assertEqual(ordinary["status"], 200, ordinary["body"])
        editor = self.production_user("Editor das duas áreas", {"view": True, "edit": True}, fill=True)
        page = self.request("/producao", user=editor, query="unit=NRD")
        self.assertIn('data-can-launch-rain="true"', page["body"])
        self.assertIn("production-sheet-rain-col", page["body"])
        self.assertIn('data-sector-field="rain"', page["body"])
        saved = self.request(batch, user=editor, method="POST", body={**unit, "service_front_id": 901, "sectors": [row]})
        self.assertEqual(saved["status"], 201, saved["body"])
        blind = self.request("/api/production-rain/shift", user=editor, method="PUT",
                             body={"unit": "NRD", "date": day, "shift": letter, "volumes": {"901@3002": 8}})
        self.assertEqual(blind["status"], 400)
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT volume_mm FROM production_rain_records").fetchone()[0], 4)

    def test_menu_page_permissions_and_units(self):
        self.entry("NRD", "2026-12-10", 902, "3002")
        page = self.request("/producao/chuva", user=self.admin, query="unit=NRD")
        self.assertEqual(page["status"], 200)
        html = page["body"]
        self.assertIn('data-rain-api="/api/production-rain"', html)
        self.assertIn('id="rain-launch-open"', html)
        self.assertIn('id="rain-export-unit"', html)
        catalog = self.request("/producao/cadastros", user=self.admin)
        self.assertEqual(catalog["status"], 200)
        for asset in ('id="rain-points-open"', 'id="rain-points-modal"', 'id="rain-points-table"',
                      '/js/producao/production-rain-points.js'):
            self.assertNotIn(asset, html)
            self.assertIn(asset, catalog["body"])
        catalog_header = catalog["body"].split('<nav class="section-header"', 1)[1].split('</nav>', 1)[0]
        self.assertNotIn('id="rain-points-open"', catalog_header)
        self.assertIn('id="rain-inconsistency-alert"', html)
        self.assertNotIn('id="production-flyout"', html)
        menu = html.split('<nav class="section-header"', 1)[1].split("</nav>", 1)[0]
        self.assertLess(menu.index('href="/producao"'), menu.index('href="/producao/chuva"'))  # abaixo de Frentes e serviços
        self.assertRegex(menu, r'href="/producao/chuva"[^>]*aria-current="page"')
        emission = self.request("/emitir-posicao-global", user=self.admin)["body"]
        rain_card = emission.split('aria-labelledby="emission-rain-title"', 1)[1].split('</section>', 1)[0]
        self.assertLess(rain_card.index('id="emit-global-production-rain"'), rain_card.index('id="emit-global-rain"'))
        production = self.request("/producao", user=self.admin)["body"]
        sheet = production.split('id="production-sheet-modal"', 1)[1].split('</section>', 1)[0]
        self.assertIn('id="production-sheet-rows"', sheet)
        self.assertIn('Chuva (mm)', sheet)
        self.assertNotIn('Pontos fixos de chuva', sheet)
        self.assertNotIn('Posição de Campo', sheet)
        self.assertNotIn('id="rain-points-table"', production)

        # Área nova começa negada, mesmo para quem já tem a Produção Agrícola.
        denied = self.production_user("Sem Chuva", {"view": False, "edit": False})
        self.assertEqual(self.request("/producao/chuva", user=denied)["status"], 403)
        self.assertEqual(self.request("/api/production-rain", user=denied, query="unit=NRD")["status"], 403)
        self.assertEqual(self.request("/emitir-posicao-global", user=denied)["status"], 403)

        viewer = self.production_user("Consulta Chuva", {"view": True, "edit": False})
        page = self.request("/producao/chuva", user=viewer)
        self.assertEqual(page["status"], 200)
        self.assertNotIn('id="rain-launch-open"', page["body"])
        self.assertEqual(self.request("/api/production-rain", user=viewer, query="unit=NRD")["status"], 200)
        self.assertEqual(self.request("/api/production-rain", user=viewer, query="unit=PPT")["status"], 403)  # unidade não liberada
        report = json.loads(self.request("/api/production-rain/report", user=viewer)["body"])
        self.assertEqual([unit["code"] for unit in report["units"]], ["NRD"])
        self.assertEqual(self.request("/api/production-rain/shift", user=viewer, method="PUT", body={})["status"], 403)

        editor = self.production_user("Lança Chuva", {"view": True, "edit": True})
        editor_catalog = self.request("/producao/cadastros", user=editor)
        self.assertEqual(editor_catalog["status"], 200)
        self.assertNotIn('id="rain-points-open"', editor_catalog["body"])
        self.assertNotIn('id="rain-points-modal"', editor_catalog["body"])
        self.assertNotIn('id="rain-points-table"', editor_catalog["body"])
        point_endpoint = "/api/production-rain/points"
        point = {"unit": "NRD", "name": "Base 01"}
        self.assertEqual(self.request(point_endpoint, user=editor, method="PUT", body=point)["status"], 403)
        self.assertEqual(self.request(point_endpoint, user=editor, query="unit=PPT")["status"], 403)
        self.assertEqual(self.request(point_endpoint, user=editor, query="scope=all")["status"], 403)
        self.assertEqual(self.request(point_endpoint, user=self.admin, method="PUT", body=point)["status"], 200)
        points = json.loads(self.request(point_endpoint, user=self.admin, query="unit=NRD")["body"])["points"]
        self.assertEqual([(item["unit_code"], item["name"]) for item in points], [("NRD", "Base 01")])
        cross_unit = {**point, "unit": "PPT", "id": points[0]["id"], "version": points[0]["version"]}
        self.assertEqual(self.request(point_endpoint, user=self.admin, method="PUT", body=cross_unit)["status"], 400)
        self.assertEqual(json.loads(self.request(point_endpoint, user=self.admin, query="unit=PPT")["body"])["points"], [])
        ppt_point = {"unit": "PPT", "name": "Recalque PPT"}
        self.assertEqual(self.request(point_endpoint, user=self.admin, method="PUT", body=ppt_point)["status"], 200)
        all_points = self.request(point_endpoint, user=self.admin, query="scope=all")
        self.assertEqual(all_points["status"], 200)
        self.assertEqual([(item["unit_code"], item["name"]) for item in json.loads(all_points["body"])["points"]],
                         [("NRD", "Base 01"), ("PPT", "Recalque PPT")])
        for unit, name in (("NRD", "Base 01"), ("PPT", "Recalque PPT")):
            board = self.request("/api/production-rain", user=self.admin, query=f"unit={unit}")
            self.assertEqual(board["status"], 200)
            unit_board = json.loads(board["body"])["unit"]
            self.assertFalse(unit_board["off_season"])
            fixed = [item for item in unit_board["locations"] if item.get("point_type")]
            self.assertEqual([item["label"] for item in fixed], [name])
            self.assertTrue(all(value is None for value in fixed[0]["values"]))
            launch = self.request("/api/production-rain/shift", user=self.admin, query=f"unit={unit}")
            self.assertEqual(launch["status"], 200)
            form = json.loads(launch["body"])
            self.assertFalse(form["off_season"])
            launch_points = [item for item in form["locations"] if item.get("point_type")]
            self.assertEqual([(item["label"], item["sector"]) for item in launch_points], [(name, "")])

        updated = {**point, "id": points[0]["id"], "version": points[0]["version"], "name": "Base Central"}
        with storage.connection() as conn:
            conn.execute("UPDATE production_rain_points SET kind='Base', farm='Fazenda A', is_active=0 WHERE id=?",
                         (points[0]["id"],))
        self.assertEqual(self.request(point_endpoint, user=self.admin, method="PUT", body=updated)["status"], 200)
        edited = json.loads(self.request(point_endpoint, user=self.admin, query="unit=NRD")["body"])["points"][0]
        self.assertEqual((edited["name"], edited["kind"], edited["farm"], edited["is_active"]),
                         ("Base Central", "Base", "Fazenda A", False))
        current = field_rain.shift_from_index(field_rain.current_shift_index())
        self.entry("NRD", current[0], 901, "3002")
        self.entry("NRD", current[0], 902, "3002")
        form = json.loads(self.request("/api/production-rain/shift", user=editor, query="unit=NRD")["body"])
        volumes = {"901@3002": 2.5, "902@3002": 6}
        saved = self.request("/api/production-rain/shift", user=editor, method="PUT",
                             body={"unit": "NRD", "date": current[0], "shift": current[1],
                                   "revision": form["revision"], "volumes": volumes})
        self.assertEqual(saved["status"], 200, saved["body"])
        result = json.loads(saved["body"])
        self.assertEqual(result["saved"], 2)
        self.assertEqual([(item["sector"], [entry["volume"] for entry in item["items"]]) for item in result["warnings"]],
                         [("3002", [6, 2.5])])
        updated = json.loads(self.request("/api/production-rain/shift", user=editor, query="unit=NRD")["body"])
        self.assertEqual({item["key"]: item["volume"] for item in updated["locations"]}, volumes)
        empty_save = self.request("/api/production-rain/shift", user=editor, method="PUT",
                                  body={"unit": "NRD", "date": current[0], "shift": current[1],
                                        "revision": updated["revision"], "volumes": {}})
        self.assertEqual((empty_save["status"], json.loads(empty_save["body"])["saved"]), (200, 0))
        self.assertEqual(json.loads(self.request("/api/production-rain/shift", user=editor, query="unit=NRD")["body"]),
                         updated)
        blocked = self.request("/api/production-rain/shift", user=editor, method="PUT",
                               body={"unit": "PPT", "date": current[0], "shift": current[1], "volumes": {"901@1": 1}})
        self.assertEqual(blocked["status"], 403)

    def test_users_screen_lists_rain_in_production_area(self):
        page = self.request("/usuarios", user=self.admin)["body"]
        self.assertEqual(page.count('data-module-view="production_rain"'), 2)
        row = page.split('data-module-row="production_rain"', 1)[0].rsplit("<div", 1)[1]
        self.assertIn("data-production-area", page.split('data-module-row="production_rain"', 1)[1].split(">", 1)[0] + row)


if __name__ == "__main__":
    unittest.main()
