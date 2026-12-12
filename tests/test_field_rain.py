"""Chuva CTT: turnos A/B/C, acumulado de 3 dias por local de medição, permissões e menu."""
import io
import json
import re
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.models import database as db, field_rain as rain, storage
from backend.models.module_access import MODULES, landing_page
from backend.services.operational_shifts import shift_period

BRASILIA = timezone(timedelta(hours=-3))
# 10/12/2026 às 12:00 (Brasília): turno B, como no modelo do informativo.
NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=BRASILIA).timestamp())
POSITION = {
    "PPT": [["04", "1535", "green", "EM ATIVIDADE", ""], ["05", "197", "green", "EM ATIVIDADE", ""],
            ["35", "812", "green", "EM ATIVIDADE", ""]],
    "NRD": [["08", "3803", "green", "EM ATIVIDADE", ""], ["16", "3773", "green", "EM ATIVIDADE", ""],
            ["17", "3468", "yellow", "SOLO ÚMIDO", ""]],
    "RBR": [],
    "PST": [["401", "67742", "green", "EM ATIVIDADE"]],
}
SECTORS = (("1535", "485", "SANTA ROSA"), ("197", "50", "SÃO JOSÉ"), ("3", "1", "IZAURA"), ("812", "266", "PORTUGUES"),
           ("3468", "3074", "MOÇAMBIQUE"), ("67742", "1", "FAZENDA CAPAO ALTO"), ("67742", "10", "FAZENDA CAPAO ALTO"))


class FieldRainDatabase(unittest.TestCase):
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
        db.initialize_units([
            {"code": code, "name": definition["name"], "rows": POSITION[code], "metrics": [], "rain": []}
            for code, definition in db.UNIT_DEFINITIONS.items()
        ], self.admin["id"])
        for sector, section, description in SECTORS:
            db.save_sector_base_item(sector, section, description, self.admin["id"])
        self.set_section("PST", "401", "10")  # Polo MS: seção escolhida na Sacarose.

    def set_section(self, unit, front, section, sector="67742"):
        """Simula a seção escolhida na Sacarose para a frente (Polo MS: chuva por setor + seção)."""
        with storage.connection() as conn:
            conn.execute("""INSERT INTO sacarose_positions(unit_code,front,sector,section,exclude_image,updated_by,updated_at)
                            VALUES (?,?,?,?,0,?,0)
                            ON CONFLICT(unit_code, front) DO UPDATE SET section=excluded.section""",
                         (unit, front, sector, section, self.admin["id"]))

    def set_position(self, unit, rows):
        """Simula a atualização da Posição de Campo (frentes e setores)."""
        with storage.connection() as conn:
            data = json.loads(conn.execute("SELECT data_json FROM units WHERE code=?", (unit,)).fetchone()[0])
            data["rows"] = rows
            conn.execute("UPDATE units SET data_json=?, version=version+1 WHERE code=?", (json.dumps(data), unit))

    def save_position(self, unit, rows, work_date, shift="A"):
        definition = db.UNIT_DEFINITIONS[unit]
        start, _ = shift_period(work_date, shift)
        with patch("backend.models.units.time.time", return_value=start + 60):
            db.save_unit({"code": unit, "name": definition["name"], "rows": rows, "metrics": [], "rain": []},
                         definition["position"], self.admin["id"])

    def launch(self, unit, work_date, shift, volumes, *, actor=None, now=NOW):
        form = rain.field_rain_shift_form(unit, work_date, shift, now=now)
        return rain.save_field_rain_shift({"unit": unit, "date": work_date, "shift": shift, "volumes": volumes,
                                          "revision": form["revision"]},
                                          (actor or self.admin)["id"], now=now)


class FieldRainModelTests(FieldRainDatabase):
    def test_shift_sequence_labels_and_three_day_window(self):
        reference = rain.shift_index("2026-12-10", "B")
        self.assertEqual(rain.shift_from_index(reference - 2), ("2026-12-09", "C"))
        self.assertEqual(rain.shift_from_index(reference + 2), ("2026-12-11", "A"))
        start, accumulation_end = rain.window_bounds(reference)
        self.assertEqual((rain.shift_label(start), rain.shift_label(accumulation_end)), ("07/12 TA", "09/12 TC"))
        self.assertEqual(rain.current_shift_index(NOW), reference)
        for hour, minute, shift in ((7, 19, "A"), (7, 20, "B"), (15, 39, "B"), (15, 40, "C")):
            moment = int(datetime(2026, 12, 10, hour, minute, tzinfo=BRASILIA).timestamp())
            self.assertEqual(rain.shift_from_index(rain.current_shift_index(moment)), ("2026-12-10", shift))
        board = rain.field_rain_board("PPT", now=NOW)
        midnight = int(datetime(2026, 12, 11, 0, 0, tzinfo=BRASILIA).timestamp())
        self.assertEqual(rain.shift_from_index(rain.current_shift_index(midnight - 1)), ("2026-12-10", "C"))
        self.assertEqual(rain.shift_from_index(rain.current_shift_index(midnight)), ("2026-12-11", "A"))
        report = rain.field_rain_report("2026-12-10", "C", now=midnight)
        self.assertEqual((report["reference"]["date"], report["reference"]["shift"]), ("2026-12-10", "C"))
        self.assertEqual((board["window"]["start"]["label"], board["window"]["end"]["label"]), ("07/12 TA", "10/12 TB"))
        accumulation = board["window"]["accumulation"]
        self.assertEqual((accumulation["start"]["label"], accumulation["end"]["label"], accumulation["days"]), ("07/12 TA", "09/12 TC", 3))
        # Colunas: turnos A, B e C do dia de referência; o de referência fica marcado.
        columns = board["window"]["columns"]
        self.assertEqual([column["label"] for column in columns], ["10/12 TA", "10/12 TB"])  # turno B: sem o TC
        self.assertEqual([column["is_reference"] for column in columns], [False, True])
        self.assertEqual(len(board["window"]["shifts"]), 11)  # 07/12 TA a 10/12 TB
        self.assertEqual(rain.day_columns(rain.shift_index("2026-12-10", "A")), [rain.shift_index("2026-12-10", "A")])
        self.assertEqual(len(rain.day_columns(rain.shift_index("2026-12-10", "C"))), 3)

    def test_shift_form_pulls_fronts_from_position_and_farms_from_sector_base(self):
        form = rain.field_rain_shift_form("PPT", now=NOW)
        self.assertEqual((form["date"], form["shift"], form["is_current"], form["launched"]), ("2026-12-10", "B", True, False))
        self.assertEqual([(item["label"], item["sector"], item["farm"]) for item in form["locations"]], [
            ("Usina", "", "Cocal Paraguaçu Paulista"), ("Frente 04", "1535", "SANTA ROSA"),
            ("Frente 05", "197", "SÃO JOSÉ"), ("Frente 35", "812", "PORTUGUES"),
        ])
        self.assertTrue(all(item["volume"] is None for item in form["locations"]))
        # NRD: frentes 13–22 aparecem como equipes 3–12 (modelo); a 08 continua Frente 08.
        nrd = rain.field_rain_shift_form("NRD", now=NOW)
        self.assertEqual([item["label"] for item in nrd["locations"]], ["Usina", "Frente 08", "Equipe 6", "Equipe 7"])
        self.assertEqual(nrd["locations"][3]["farm"], "MOÇAMBIQUE")
        self.assertEqual(nrd["locations"][1]["farm"], "")  # setor fora da Base de Setores
        self.assertTrue(rain.field_rain_shift_form("RBR", now=NOW)["off_season"])
        # Setor com várias seções da mesma fazenda.
        self.assertEqual(rain.field_rain_shift_form("PST", now=NOW)["locations"][1]["farm"], "FAZENDA CAPAO ALTO")
        # Usina sem setor: ponto fixo da unidade, com o nome "Cocal <unidade>".
        self.launch("PPT", "2026-12-10", "A", {"USINA": 1, "04": 0, "05": 0, "35": 0})
        mill = rain.field_rain_shift_form("PPT", "2026-12-10", "A", now=NOW)["locations"][0]
        self.assertEqual((mill["sector"], mill["farm"], mill["volume"]), ("", "Cocal Paraguaçu Paulista", 1))

    def test_board_accumulates_the_three_previous_days_by_measurement_location(self):
        # 07/12 TC: Frente 05 no setor 197; depois muda para o setor 3 (Izaura).
        self.launch("PPT", "2026-12-07", "C", {"USINA": 2, "04": 5, "05": 4, "35": 5})
        self.set_position("PPT", [["04", "1535", "green", "EM ATIVIDADE", ""], ["05", "3", "green", "EM ATIVIDADE", ""],
                                  ["35", "812", "green", "EM ATIVIDADE", ""]])
        for work_date, shift, volumes in (
            ("2026-12-08", "A", {"USINA": 10, "04": 12, "05": 8, "35": 9}),
            ("2026-12-09", "C", {"USINA": 6, "04": 9, "05": 10, "35": 7}),
            ("2026-12-10", "A", {"USINA": 15, "04": 27, "05": 20, "35": 15}),
            ("2026-12-10", "B", {"USINA": 0, "04": 0, "05": 0, "35": 0}),
        ):
            self.launch("PPT", work_date, shift, volumes)
        board = rain.field_rain_board("PPT", now=NOW)
        self.assertEqual(board["reference"], {"date": "2026-12-10", "shift": "B", "label": "10/12 TB", "explicit": False})
        unit = board["unit"]
        self.assertEqual((unit["code"], unit["title"], unit["off_season"]), ("PPT", "Paraguaçu Paulista", False))
        rows = {item["label"]: item for item in unit["locations"]}
        self.assertEqual(list(rows), ["Usina", "Frente 04", "Frente 05", "Frente 35"])
        # Situação da frente vem da Posição de Campo (bolinha na tela); a Usina não tem.
        self.assertEqual(rows["Frente 04"]["status"], {"label": "EM ATIVIDADE", "group": "active"})
        self.assertIsNone(rows["Usina"]["status"])
        nrd = {item["label"]: item for item in rain.field_rain_board("NRD", now=NOW)["unit"]["locations"]}
        self.assertEqual(nrd["Equipe 7"]["status"]["group"], "wet")
        self.assertEqual(nrd["Frente 08"]["farm"], "")  # setor 3803 sem cadastro: a tela avisa
        self.assertEqual((rows["Usina"]["sector"], rows["Usina"]["farm"], rows["Usina"]["is_mill"]),
                         ("", "Cocal Paraguaçu Paulista", True))
        # Acumulado = 07/12, 08/12 e 09/12; o dia 10 (TA 15, TB 0) aparece só nas colunas.
        self.assertEqual(rows["Usina"]["accumulated"], 2 + 10 + 6)
        self.assertEqual(rows["Frente 04"]["values"], [27, 0])  # 10/12 TA e TB
        self.assertEqual((rows["Frente 04"]["accumulated"], rows["Frente 04"]["since"]), (5 + 12 + 9, None))
        moved = rows["Frente 05"]
        self.assertEqual((moved["sector"], moved["farm"], moved["accumulated"], moved["moved"]), ("3", "IZAURA", 8 + 10, True))
        self.assertIsNone(moved["since"])  # a chuva é do setor: o 07/12 TC ficou no setor 197
        # 07/12 TC foi no setor anterior: não entra no local atual.
        self.assertEqual(moved["window_values"], [None, None, None, 8, None, None, None, None, 10, 20, 0])
        self.assertEqual(moved["values"], [20, 0])
        self.assertEqual(unit["last_update"]["label"], "10/12 TB")
        self.assertEqual([item["label"] for item in unit["launched"]], ["07/12 TC", "08/12 TA", "09/12 TC", "10/12 TA", "10/12 TB"])

    def test_ms_units_compare_sector_and_section(self):
        # PST: 401 e 402 no mesmo setor e seções diferentes; 403 na mesma seção da 401; 404 sem seção.
        self.set_position("PST", [["401", "67742", "green", "EM ATIVIDADE"], ["402", "67742", "green", "EM ATIVIDADE"],
                                  ["403", "67742", "green", "EM ATIVIDADE"], ["404", "67742", "green", "EM ATIVIDADE"]])
        for front, section in (("401", "10"), ("402", "1"), ("403", "10"), ("404", "")):
            self.set_section("PST", front, section)
        form = rain.field_rain_shift_form("PST", now=NOW)
        self.assertEqual(form["area_label"], "Seção / Setor")
        self.assertEqual([(item["label"], item["sector"]) for item in form["locations"][1:]],
                         [("Frente 401", "67742/10"), ("Frente 402", "67742/1"), ("Frente 403", "67742/10"), ("Frente 404", "67742")])
        self.assertEqual(form["missing_sections"], [{"label": "Frente 404", "sector": "67742"}])
        # Sem seção preenchida: o lançamento é bloqueado até preencher na Sacarose.
        volumes = {"USINA": 0, "401": 5, "402": 8, "403": 5, "404": 5}
        with self.assertRaisesRegex(ValueError, "Setor não preenchido na Posição de Campo: Frente 404"):
            self.launch("PST", "2026-12-10", "A", volumes)
        self.set_section("PST", "404", "1")
        # O aviso compara o par completo e o salvamento mantém cada medição.
        saved = self.launch("PST", "2026-12-10", "A", {**volumes, "403": 6, "404": 8})
        self.assertEqual([warning["sector"] for warning in saved["warnings"]], ["67742/10"])
        unit = rain.field_rain_board("PST", now=NOW)["unit"]
        self.assertEqual(unit["missing_sections"], [])
        self.assertEqual([(item["sector"], item["farm"], item["values"][0]) for item in unit["locations"][1:]],
                         [("67742/10", "FAZENDA CAPAO ALTO", 5), ("67742/1", "FAZENDA CAPAO ALTO", 8),
                          ("67742/10", "FAZENDA CAPAO ALTO", 6), ("67742/1", "FAZENDA CAPAO ALTO", 8)])
        # PPT continua por setor.
        self.assertEqual(rain.field_rain_shift_form("PPT", now=NOW)["area_label"], "Setor")

    def test_ms_old_records_with_sector_only_keep_accumulated(self):
        # Lançamento anterior à regra (gravado só com o setor) continua no acumulado do par setor/seção.
        with storage.connection() as conn:
            conn.execute("""INSERT INTO field_rain_records(unit_code,work_date,shift,location_key,sector,volume_mm,updated_by,updated_at)
                            VALUES ('PST','2026-12-09','B','401','67742',12,?,0)""", (self.admin["id"],))
        location = rain.field_rain_board("PST", "2026-12-10", "B", now=NOW)["unit"]["locations"][1]
        self.assertEqual((location["sector"], location["accumulated"], location["moved"]), ("67742/10", 12, False))

    def test_ms_old_records_stay_with_their_own_front(self):
        # Antes do setor: 401 e 404 na seção 67742 com volumes diferentes (gravados só com a seção).
        self.set_position("PST", [["401", "67742", "green", "EM ATIVIDADE"], ["404", "67742", "green", "EM ATIVIDADE"]])
        self.set_section("PST", "401", "10")
        self.set_section("PST", "404", "1")
        with storage.connection() as conn:
            for front, volume in (("401", 3), ("404", 5)):
                conn.execute("""INSERT INTO field_rain_records(unit_code,work_date,shift,location_key,sector,volume_mm,updated_by,updated_at)
                                VALUES ('PST','2026-12-09','B',?,'67742',?,?,0)""", (front, volume, self.admin["id"]))
        unit = rain.field_rain_board("PST", "2026-12-10", "B", now=NOW)["unit"]
        # Cada setor fica com a própria chuva (sem pegar o maior volume da seção) e não há inconsistência.
        self.assertEqual([(item["sector"], item["accumulated"]) for item in unit["locations"][1:]],
                         [("67742/10", 3), ("67742/1", 5)])
        self.assertEqual(unit["inconsistencies"], [])
        self.set_position("PST", [["401", "67742", "green", "EM ATIVIDADE"],
                                  ["404", "67742", "green", "EM ATIVIDADE"],
                                  ["405", "67742", "green", "EM ATIVIDADE"]])
        self.set_section("PST", "405", "10")
        report = rain.field_rain_report("2026-12-10", "B", units=("PST",), now=NOW)
        accumulated = {item["key"]: item["accumulated"] for item in report["units"][0]["locations"]}
        self.assertEqual((accumulated["401"], accumulated["405"]), (3, 0))

    def test_mill_keeps_its_rain_whatever_sector_was_saved(self):
        # Lançamentos antigos da Usina com setores diferentes (ou vazio) continuam somando.
        with storage.connection() as conn:
            for work_date, sector, volume in (("2026-12-08", "", 20), ("2026-12-09", "704", 30)):
                conn.execute("""INSERT INTO field_rain_records(unit_code,work_date,shift,location_key,sector,volume_mm,updated_by,updated_at)
                                VALUES ('PPT',?,'B','USINA',?,?,?,0)""", (work_date, sector, volume, self.admin["id"]))
        self.launch("PPT", "2026-12-10", "A", {"USINA": 4, "04": 0, "05": 0, "35": 0})
        mill = rain.field_rain_board("PPT", "2026-12-10", "B", now=NOW)["unit"]["locations"][0]
        self.assertEqual((mill["sector"], mill["accumulated"], mill["values"][0]), ("", 50, 4))
        # Frente no mesmo setor antigo da Usina não herda a chuva da Usina.
        self.set_position("PPT", [["04", "704", "green", "EM ATIVIDADE", ""]])
        front = rain.field_rain_board("PPT", "2026-12-10", "B", now=NOW)["unit"]["locations"][1]
        self.assertEqual(front["accumulated"], 0)

    def test_default_reference_is_latest_launch_within_three_days(self):
        board = rain.field_rain_board("PPT", now=NOW)
        self.assertEqual((board["reference"]["label"], board["reference"]["explicit"]), ("10/12 TB", False))
        self.assertTrue(all(item["accumulated"] is None for item in board["unit"]["locations"]))
        self.launch("PPT", "2026-12-05", "A", {"USINA": 3, "04": 3, "05": 3, "35": 3})  # fora da janela
        self.assertEqual(rain.field_rain_board("PPT", now=NOW)["reference"]["label"], "10/12 TB")
        self.launch("PPT", "2026-12-09", "A", {"USINA": 1, "04": 2, "05": 3, "35": 4})
        board = rain.field_rain_board("PPT", now=NOW)
        self.assertEqual(board["reference"]["label"], "09/12 TA")
        self.assertEqual(board["window"]["start"]["label"], "06/12 TA")
        # O informativo usa o último turno lançado em qualquer unidade.
        self.launch("PST", "2026-12-10", "A", {"USINA": 5, "401": 2})
        report = rain.field_rain_report(now=NOW)
        self.assertEqual(report["reference"]["label"], "10/12 TA")
        front = report["units"][0]["locations"][1]
        # Colunas 09/12 TB, 09/12 TC e 10/12 TA: o 09/12 TA só entra no acumulado.
        self.assertEqual((front["label"], front["values"], front["accumulated"]), ("Frente 04", [None], 2))

    def test_history_can_be_read_by_reference_and_future_shifts_are_rejected(self):
        self.launch("PPT", "2026-11-20", "C", {"USINA": 7, "04": 1, "05": 0, "35": 2})
        self.save_position("PPT", POSITION["PPT"], "2026-11-21")
        board = rain.field_rain_board("PPT", "2026-11-21", "A", now=NOW)
        self.assertEqual((board["reference"]["label"], board["reference"]["explicit"]), ("21/11 TA", True))
        usina = board["unit"]["locations"][0]
        self.assertEqual((usina["values"], usina["accumulated"]), ([None], 7))  # referência TA: só a coluna TA  # 20/11 só no acumulado
        for work_date, shift in (("2026-12-10", "C"), ("2026-12-11", "A")):
            with self.subTest(shift=shift), self.assertRaisesRegex(ValueError, "ainda não começou"):
                rain.field_rain_board("PPT", work_date, shift, now=NOW)
        for work_date, shift in (("10/12/2026", "A"), ("2026-12-10", "D"), ("2026-02-30", "A"), ("2026-12-10", None)):
            with self.subTest(date=work_date, shift=shift), self.assertRaises(ValueError):
                rain.field_rain_board("PPT", work_date, shift, now=NOW)

    def test_reference_filter_uses_the_latest_position_on_the_selected_day(self):
        previous, today = "2026-12-09", "2026-12-10"
        self.launch("PPT", "2026-12-08", "C", {"USINA": 0, "04": 8, "05": 0, "35": 0})
        self.save_position("PPT", [["04", "812", "", "EM ATIVIDADE"]], previous)
        self.save_position("PPT", [["04", "1535", "", "SOLO ÚMIDO"]], previous, "B")
        self.launch("PPT", previous, "B", {"USINA": 0, "04": 7})
        self.save_position("PPT", [["04", "3", "", "EM ATIVIDADE"]], today)

        past = rain.field_rain_board("PPT", previous, "B", now=NOW)["unit"]
        self.assertTrue(past["position_date_only"])
        self.assertEqual([item["key"] for item in past["locations"]], ["USINA", "4"])
        front = past["locations"][1]
        self.assertEqual((front["sector"], front["farm"], front["status"]["label"], front["values"], front["accumulated"]),
                         ("1535", "SANTA ROSA", "SOLO ÚMIDO", [None, 7], 8))

        current = rain.field_rain_board("PPT", today, "A", now=NOW)["unit"]["locations"][1]
        self.assertEqual((current["sector"], current["farm"]), ("3", "IZAURA"))
        no_position = rain.field_rain_board("PPT", "2026-12-08", "C", now=NOW)["unit"]
        self.assertEqual((no_position["empty_title"], no_position["locations"]), ("SEM POSIÇÃO NO DIA", []))

        form = rain.field_rain_shift_form("PPT", previous, "C", now=NOW)
        self.assertEqual(form["locations"][1]["sector"], "3")  # Primeiro lançamento usa a posição atual.
        report = rain.field_rain_report(previous, "B", now=NOW, units=("PPT",))["units"][0]
        self.assertEqual(report["locations"][1]["sector"], "3")

    def test_reference_filter_preserves_the_historical_section_and_sector_in_ms(self):
        previous, today = "2026-12-09", "2026-12-10"
        self.save_position("PST", [["401", "67742", "", "EM ATIVIDADE", "", "10"]], previous)
        self.launch("PST", previous, "C", {"USINA": 0, "401": 6})
        self.save_position("PST", [["401", "67742", "", "EM ATIVIDADE", "", "1"]], today)

        past = rain.field_rain_board("PST", previous, "C", now=NOW)["unit"]["locations"][1]
        current = rain.field_rain_board("PST", today, "A", now=NOW)["unit"]["locations"][1]
        self.assertEqual((past["sector"], past["values"]), ("67742/10", [None, None, 6]))
        self.assertEqual((current["sector"], current["accumulated"]), ("67742/1", 0))

    def test_relaunch_during_the_open_shift_writes_the_current_sector(self):
        during_shift_a = NOW - 6 * 3600
        self.launch("PPT", "2026-12-10", "A", {"USINA": 1, "04": 4, "05": 0, "35": 0}, now=during_shift_a)
        self.set_position("PPT", [["04", "9999", "green", "EM ATIVIDADE", ""], ["05", "197", "green", "EM ATIVIDADE", ""],
                                  ["35", "812", "green", "EM ATIVIDADE", ""]])
        # O popup mostra o setor novo e não traz o volume lançado no setor antigo.
        form = {item["label"]: item for item in rain.field_rain_shift_form("PPT", "2026-12-10", "A", now=during_shift_a)["locations"]}
        self.assertEqual((form["Frente 04"]["sector"], form["Frente 04"]["volume"]), ("9999", None))
        self.launch("PPT", "2026-12-10", "A", {"USINA": 1, "04": 6.25, "05": 0, "35": 0}, now=during_shift_a)
        with storage.connection() as conn:
            rows = conn.execute("SELECT sector, volume_mm FROM field_rain_records WHERE unit_code='PPT' AND work_date='2026-12-10' AND shift='A' AND location_key='4'").fetchall()
        self.assertEqual([tuple(row) for row in rows], [("9999", 6.2)])
        self.set_position("PPT", [["04", "9999", "green", "EM ATIVIDADE", ""], ["05", "1535", "green", "EM ATIVIDADE", ""]])
        report = rain.field_rain_report("2026-12-10", "A", now=NOW)
        recovered = next(item for item in report["units"][0]["locations"] if item["key"] == "5")
        self.assertEqual(recovered["values"], [4])
        self.set_position("PPT", [["04", "9999", "green", "EM ATIVIDADE", ""], ["05", "197", "green", "EM ATIVIDADE", ""],
                                  ["35", "812", "green", "EM ATIVIDADE", ""]])
        self.launch("PPT", "2026-12-10", "B", {"USINA": 0, "04": 3, "05": 0, "35": 0})
        front = rain.field_rain_board("PPT", now=NOW)["unit"]["locations"][1]
        self.assertEqual((front["sector"], front["values"], front["accumulated"]), ("9999", [6.2, 3], None))

    def test_stale_popup_cannot_replace_newer_rain_or_use_old_sector(self):
        work_date, shift = "2026-12-10", "B"
        form = rain.field_rain_shift_form("PPT", work_date, shift, now=NOW)
        volumes = {"USINA": 4, "04": 2, "05": 0, "35": 0}
        self.launch("PPT", work_date, shift, volumes)
        payload = {"unit": "PPT", "date": work_date, "shift": shift,
                   "revision": form["revision"], "volumes": {**volumes, "USINA": 0}}
        with self.assertRaisesRegex(ValueError, "mudaram"):
            rain.save_field_rain_shift(payload, self.admin["id"], now=NOW)
        latest = rain.field_rain_shift_form("PPT", work_date, shift, now=NOW)
        self.assertEqual(latest["locations"][0]["volume"], 4)
        self.set_position("PPT", [["04", "9999", "green", "EM ATIVIDADE", ""],
                                  ["05", "197", "green", "EM ATIVIDADE", ""],
                                  ["35", "812", "green", "EM ATIVIDADE", ""]])
        with self.assertRaisesRegex(ValueError, "mudaram"):
            rain.save_field_rain_shift({**payload, "revision": latest["revision"]}, self.admin["id"], now=NOW)

    def test_closed_shift_correction_keeps_its_original_locations(self):
        previous = "2026-12-09"
        self.launch("PPT", previous, "C", {"USINA": 2, "04": 10, "05": 5, "35": 0})
        self.launch("PST", "2026-12-10", "A", {"USINA": 1, "401": 8})
        self.set_position("PPT", [["04", "3", "green", "EM ATIVIDADE"], ["09", "197", "green", "EM ATIVIDADE"]])
        self.set_position("PST", [["401", "67742", "green", "EM ATIVIDADE"]])
        self.set_section("PST", "401", "1")

        before = rain.field_rain_shift_form("PPT", previous, "C", now=NOW)
        self.assertEqual([(row["key"], row["sector"], row["volume"]) for row in before["locations"]],
                         [("USINA", "", 2), ("4", "1535", 10), ("5", "197", 5), ("35", "812", 0)])
        self.assertTrue(before["locations"][1]["recorded_position"])
        self.set_position("PPT", [])
        self.launch("PPT", previous, "C", {"USINA": 2, "04": 7, "05": 5, "35": 0})
        self.launch("PST", "2026-12-10", "A", {"USINA": 1, "401": 6})

        with storage.connection() as conn:
            self.assertEqual([tuple(row) for row in conn.execute(
                "SELECT unit_code, sector, volume_mm FROM field_rain_records WHERE location_key IN ('4', '401') ORDER BY unit_code"
            )], [("PPT", "1535", 7), ("PST", "67742/10", 6)])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM field_rain_sector_history").fetchone()[0], 0)
        self.assertEqual(rain.field_rain_shift_form("PST", now=NOW)["locations"][1]["sector"], "67742/1")

    def test_rain_belongs_to_the_sector_and_a_sector_change_resets_the_accumulated(self):
        for work_date, shift, volumes in (("2026-12-08", "A", {"USINA": 1, "04": 10, "05": 7, "35": 2}),
                                          ("2026-12-09", "B", {"USINA": 1, "04": 5, "05": 3, "35": 1}),
                                          ("2026-12-10", "A", {"USINA": 0, "04": 4, "05": 2, "35": 0})):
            self.launch("PPT", work_date, shift, volumes)
        rows = {item["label"]: item for item in rain.field_rain_board("PPT", now=NOW)["unit"]["locations"]}
        self.assertEqual((rows["Frente 04"]["accumulated"], rows["Frente 05"]["accumulated"]), (15, 10))
        # Frente 04 vai para um setor sem chuva nos 3 dias: setor e fazenda novos, acumulado zerado na hora.
        # Frente 35 vai para o setor 197, onde a Frente 05 mediu chuva: passa a mostrar a chuva desse setor.
        self.set_position("PPT", [["04", "3", "green", "EM ATIVIDADE", ""], ["05", "812", "green", "EM ATIVIDADE", ""],
                                  ["35", "197", "green", "EM ATIVIDADE", ""]])
        rows = {item["label"]: item for item in rain.field_rain_board("PPT", now=NOW)["unit"]["locations"]}
        self.assertEqual((rows["Frente 04"]["sector"], rows["Frente 04"]["farm"], rows["Frente 04"]["accumulated"],
                          rows["Frente 04"]["values"], rows["Frente 04"]["moved"]), ("3", "IZAURA", 0, [None], True))  # referência 10/12 TA
        self.assertEqual((rows["Frente 35"]["sector"], rows["Frente 35"]["accumulated"], rows["Frente 35"]["values"]),
                         ("197", 10, [2]))
        self.assertEqual((rows["Frente 05"]["sector"], rows["Frente 05"]["accumulated"]), ("812", 3))
        report = {item["label"]: item for item in rain.field_rain_report(now=NOW)["units"][0]["locations"]}
        self.assertEqual(report["Frente 04"]["accumulated"], 0)
        # Nada foi apagado: a chuva do setor antigo continua no histórico.
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM field_rain_records WHERE sector='1535'").fetchone()[0], 3)
        # Duas frentes no mesmo setor podem lançar volumes diferentes.
        self.set_position("PPT", [["04", "197", "green", "EM ATIVIDADE", ""], ["05", "197", "green", "EM ATIVIDADE", ""]])
        saved = self.launch("PPT", "2026-12-10", "B", {"USINA": 0, "04": 6, "05": 9})
        self.assertEqual([item["volume"] for item in saved["warnings"][0]["items"]], [6, 9])
        unit = rain.field_rain_board("PPT", now=NOW)["unit"]
        report = rain.field_rain_report(now=NOW, units=("PPT",))["units"][0]
        for locations in (unit["locations"], report["locations"]):
            rows = {item["label"]: item for item in locations}
            self.assertEqual((rows["Frente 04"]["values"], rows["Frente 05"]["values"]), ([2, 6], [2, 9]))
        tomorrow = NOW + 24 * 60 * 60
        rows = {item["label"]: item for item in rain.field_rain_board("PPT", "2026-12-11", "A", now=tomorrow)["unit"]["locations"]}
        self.assertEqual((rows["Frente 04"]["accumulated"], rows["Frente 05"]["accumulated"]), (18, 21))
        self.assertEqual([(item["sector"], item["label"], [entry["volume"] for entry in item["items"]]) for item in unit["inconsistencies"]],
                         [("197", "10/12 TB", [6, 9])])
        self.launch("PPT", "2026-12-10", "B", {"USINA": 0, "04": 9, "05": 9})  # relançar substitui
        self.assertEqual(rain.field_rain_board("PPT", now=NOW)["unit"]["inconsistencies"], [])

    def test_launch_validations(self):
        base = {"USINA": 0, "04": 0, "05": 0, "35": 0}
        revision = rain.field_rain_shift_form("PPT", "2026-12-10", "A", now=NOW)["revision"]
        rbr_revision = rain.field_rain_shift_form("RBR", "2026-12-10", "A", now=NOW)["revision"]
        cases = (
            ({"unit": "PPT", "date": "2026-12-10", "shift": "C", "volumes": base}, "ainda não começou"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {"USINA": 1}}, "Faltou o volume de: Frente 04, Frente 05, Frente 35"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "99": 1}}, "Frente 99 não está na Posição de Campo"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "4": 1}}, "repetida"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "04": -1}}, "inválido em Frente 04"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "04": 501}}, "acima de 500 mm"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "04": True}}, "inválido"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {**base, "04": "5"}}, "inválido"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": {}}, "Informe o volume"),
            ({"unit": "RBR", "date": "2026-12-10", "shift": "A", "volumes": {"USINA": 1}}, "entressafra"),
            ({"unit": "XYZ", "date": "2026-12-10", "shift": "A", "volumes": base}, "Unidade inválida"),
            ({"unit": "PPT", "date": "2026-12-10", "shift": "Z", "volumes": base}, "Turno inválido"),
        )
        for payload, message in cases:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                rain.save_field_rain_shift({**payload, "revision": rbr_revision if payload["unit"] == "RBR" else revision},
                                           self.admin["id"], now=NOW)
        with self.assertRaisesRegex(ValueError, "Usuário responsável"):
            rain.save_field_rain_shift({"unit": "PPT", "date": "2026-12-10", "shift": "A", "volumes": base}, 999, now=NOW)
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM field_rain_records").fetchone()[0], 0)

    def test_mill_name_comes_from_sector_base_and_day_update_marks_the_last_launch(self):
        self.launch("PPT", "2026-12-09", "C", {"USINA": 1, "04": 1, "05": 1, "35": 1}, now=NOW - 7200)
        self.launch("PPT", "2026-12-10", "A", {"USINA": 2, "04": 0, "05": 0, "35": 0}, now=NOW - 3600)
        unit = rain.field_rain_report(now=NOW)["units"][0]
        self.assertEqual(unit["locations"][0]["farm"], "Cocal Paraguaçu Paulista")  # 704 fora da Base de Setores
        self.assertEqual((unit["day_update"]["label"], unit["day_update"]["at"]), ("10/12 TA", NOW - 3600))
        db.save_sector_base_item("704", "186", "PATIO COCAL I", self.admin["id"])
        # Usina sem setor: sempre "Cocal <unidade>", mesmo com o setor antigo cadastrado na base.
        self.assertEqual(rain.field_rain_report(now=NOW)["units"][0]["locations"][0]["farm"], "Cocal Paraguaçu Paulista")
        self.assertEqual(rain.field_rain_shift_form("PPT", now=NOW)["locations"][0]["farm"], "Cocal Paraguaçu Paulista")
        self.assertIsNone(rain.field_rain_report(now=NOW)["units"][3]["day_update"])  # PST sem lançamento no dia

    def test_report_has_the_four_units_of_the_model_and_off_season(self):
        self.launch("PPT", "2026-12-10", "B", {"USINA": 0, "04": 1, "05": 0, "35": 0})
        report = rain.field_rain_report(now=NOW)
        self.assertEqual([unit["code"] for unit in report["units"]], ["PPT", "NRD", "RBR", "PST"])
        rbr = report["units"][2]
        self.assertEqual((rbr["off_season"], rbr["locations"], rbr["title"]), (True, [], "Rio Brilhante"))
        self.assertEqual([item["label"] for item in report["units"][1]["locations"]], ["Usina", "Frente 08", "Equipe 6", "Equipe 7"])
        self.assertEqual([item["label"] for item in report["units"][3]["locations"]], ["Usina", "Frente 401"])
        self.assertEqual(report["units"][3]["locations"][0]["farm"], "Cocal Passa Tempo")
        self.assertEqual(report["generated_at"], NOW)

    def test_removed_front_stays_in_the_board_history_but_not_in_the_informative(self):
        self.launch("PPT", "2026-12-10", "A", {"USINA": 0, "04": 1, "05": 2, "35": 3})
        self.set_position("PPT", POSITION["PPT"][:2])
        board = rain.field_rain_board("PPT", now=NOW)["unit"]["locations"]
        self.assertEqual([(item["label"], item["in_position"]) for item in board],
                         [("Usina", True), ("Frente 04", True), ("Frente 05", True), ("Frente 35", False)])
        self.assertEqual(board[3]["sector"], "812")
        self.assertNotIn("Frente 35", [item["label"] for item in rain.field_rain_report(now=NOW)["units"][0]["locations"]])
        launched = rain.field_rain_shift_form("PPT", "2026-12-10", "A", now=NOW)["locations"]
        self.assertEqual((launched[-1]["label"], launched[-1]["recorded_position"], launched[-1]["volume"]),
                         ("Frente 35", True, 3))
        self.assertEqual(len(rain.field_rain_shift_form("PPT", now=NOW)["locations"]), 3)
        # Sem frentes na posição, a unidade entra em entressafra no informativo.
        self.set_position("PPT", [])
        self.assertTrue(rain.field_rain_report(now=NOW)["units"][0]["off_season"])
        board = rain.field_rain_board("PPT", now=NOW)["unit"]
        self.assertEqual((board["off_season"], board["locations"]), (True, []))  # mesmo com lançamentos recentes
        self.assertTrue(rain.field_rain_shift_form("PPT", now=NOW)["off_season"])

    def test_user_deletion_clears_authorship_and_existing_databases_get_the_table(self):
        analyst = db.create_user("Analista Chuva", "Analyst-password-42")
        self.launch("PPT", "2026-12-10", "A", {"USINA": 0, "04": 1, "05": 0, "35": 0}, actor=analyst)
        self.assertEqual(rain.field_rain_board("PPT", now=NOW)["unit"]["last_update"]["by"], "Analista Chuva")
        db.delete_user(analyst["id"], self.admin["id"])
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT DISTINCT updated_by FROM field_rain_records").fetchall()[0][0], None)
            storage.check_integrity(conn)
            conn.execute("DROP TABLE field_rain_records")
        db.init_db()
        with storage.connection() as conn:
            self.assertIn("field_rain_records", storage._tables(conn))
            self.assertEqual(storage._tables(conn), set(storage.DATA_TABLES) | {"schema_info"})


class FieldRainHttpTests(FieldRainDatabase):
    def setUp(self):
        super().setUp()
        from backend.app import application
        self.application = application
        self.member = db.create_user("Operador", "Member-password-42")

    def request(self, path, *, user=None, method="GET", body=None, query=""):
        result = {}

        def start_response(status, headers):
            result["status"] = int(status.split()[0])
            result["headers"] = dict(headers)

        payload = json.dumps(body or {}).encode() if method != "GET" else b""
        environ = {
            "REQUEST_METHOD": method, "PATH_INFO": path, "QUERY_STRING": query,
            "CONTENT_TYPE": "application/json", "CONTENT_LENGTH": str(len(payload)),
            "wsgi.input": io.BytesIO(payload), "wsgi.url_scheme": "https",
            "HTTP_HOST": "test.invalid", "REMOTE_ADDR": "127.0.0.1",
        }
        if user is not None:
            environ["HTTP_COOKIE"] = f"{config.SESSION_COOKIE}={db.create_session(user['id'])}"
        result["body"] = b"".join(self.application(environ, start_response)).decode("utf-8")
        return result

    def user_with(self, name, rain_access):
        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["sacarose"] = {"view": True, "edit": False}
        modules["field_rain"] = rain_access
        return db.create_user(name, "Strong-password-42", role="analyst", module_access=modules)

    def test_page_and_api_require_session(self):
        self.assertEqual(self.request("/ctt/chuva")["status"], 302)
        for path in ("/api/field-rain", "/api/field-rain/report", "/api/field-rain/shift"):
            with self.subTest(path=path):
                self.assertEqual(self.request(path, query="unit=PPT")["status"], 401)
        self.assertEqual(self.request("/api/field-rain/shift", method="PUT", body={})["status"], 401)

    def test_admin_page_menu_launch_and_informative(self):
        page = self.request("/ctt/chuva", user=self.admin, query="unit=PPT")
        self.assertEqual(page["status"], 200)
        html = page["body"]
        for element in ('id="rain-board"', 'id="rain-summary"', 'id="rain-launch-open"', 'id="rain-launch-modal"',
                        'id="rain-reference-date"', 'id="rain-export-unit"', 'class="module-standard-page rain-page"'):
            self.assertIn(element, html)
        self.assertEqual(html.count('aria-current="page"'), 1)
        menu = html.split('id="ctt-flyout"', 1)[1].split("</nav>", 1)[0]
        self.assertLess(menu.index('href="/sacarose"'), menu.index('href="/ctt/chuva"'))
        self.assertLess(menu.index('href="/ctt/chuva"'), menu.index('href="/ctt/equipamentos"'))
        self.assertRegex(menu, r'href="/ctt/chuva"[^>]*aria-current="page"')
        self.assertIn("</svg><span>Chuva CTT</span>", menu)
        self.assertRegex(html, r'id="ctt-toggle" class="nav-link nav-reports-toggle is-active"')

        self.set_position("PPT", [POSITION["PPT"][0], ["05", "1535", "green", "EM ATIVIDADE", ""], POSITION["PPT"][2]])
        form = json.loads(self.request("/api/field-rain/shift", user=self.admin, query="unit=PPT")["body"])
        volumes = {item["key"]: 2.5 for item in form["locations"]}
        volumes["5"] = 6
        saved = self.request("/api/field-rain/shift", user=self.admin, method="PUT", body={
            "unit": "PPT", "date": form["date"], "shift": form["shift"], "revision": form["revision"], "volumes": volumes,
        })
        self.assertEqual(saved["status"], 200, saved["body"])
        result = json.loads(saved["body"])
        self.assertEqual(result["saved"], 4)
        self.assertEqual([(item["sector"], [entry["volume"] for entry in item["items"]]) for item in result["warnings"]],
                         [("1535", [2.5, 6])])
        board = json.loads(self.request("/api/field-rain", user=self.admin, query="unit=PPT")["body"])
        self.assertEqual(board["reference"]["label"], form["label"])
        self.assertEqual({item["key"]: item["values"][-1] for item in board["unit"]["locations"]}, volumes)
        unversioned = self.request("/api/field-rain/shift", user=self.admin, method="PUT", body={
            "unit": "PPT", "date": form["date"], "shift": form["shift"], "volumes": {**volumes, "5": 3},
        })
        self.assertEqual(unversioned["status"], 400)
        self.assertIn("Reabra Lançar chuva", json.loads(unversioned["body"])["error"])
        persisted = json.loads(self.request("/api/field-rain/shift", user=self.admin, query="unit=PPT")["body"])
        self.assertEqual({item["key"]: item["volume"] for item in persisted["locations"]}, volumes)
        future = self.request("/api/field-rain/shift", user=self.admin, method="PUT", body={
            "unit": "PPT", "date": "2999-01-01", "shift": "A", "volumes": volumes})
        self.assertEqual(future["status"], 400)
        self.assertIn("ainda não começou", json.loads(future["body"])["error"])
        self.assertEqual(self.request("/api/field-rain", user=self.admin, query="unit=XX")["status"], 400)
        self.assertEqual(self.request("/api/field-rain/shift", user=self.admin, method="PUT",
                                      body={"unit": "PPT"})["status"], 400)
        report = json.loads(self.request("/api/field-rain/report", user=self.admin)["body"])
        self.assertEqual([unit["code"] for unit in report["units"]], ["PPT", "NRD", "RBR", "PST"])

    def test_new_module_starts_denied_and_follows_view_and_edit(self):
        # Contas sem a liberação: sem página, sem API e sem item no menu; a emissão continua livre.
        self.assertEqual(self.request("/ctt/chuva", user=self.member)["status"], 403)
        self.assertEqual(self.request("/api/field-rain", user=self.member, query="unit=PPT")["status"], 403)
        self.assertEqual(self.request("/api/field-rain/report", user=self.member)["status"], 200)
        self.assertNotIn('href="/ctt/chuva"', self.request("/sacarose", user=self.member)["body"])
        emission = self.request("/emitir-posicao-global", user=self.member)["body"]
        self.assertIn('id="emit-global-rain"', emission)
        self.assertIn('/js/reports-export/rain-export.js', emission)

        viewer = self.user_with("Consulta Chuva", {"view": True, "edit": False})
        page = self.request("/ctt/chuva", user=viewer)
        self.assertEqual(page["status"], 200)
        self.assertNotIn('id="rain-launch-open"', page["body"])
        self.assertNotIn('id="rain-launch-modal"', page["body"])
        self.assertEqual(self.request("/api/field-rain", user=viewer, query="unit=PST")["status"], 200)
        self.assertEqual(self.request("/api/field-rain/shift", user=viewer, query="unit=PST")["status"], 200)
        self.assertEqual(self.request("/api/field-rain/shift", user=viewer, method="PUT", body={})["status"], 403)

        editor = self.user_with("Lança Chuva", {"view": True, "edit": True})
        self.assertIn('id="rain-launch-open"', self.request("/ctt/chuva", user=editor)["body"])
        current = json.loads(self.request("/api/field-rain/shift", user=editor, query="unit=PST")["body"])
        saved = self.request("/api/field-rain/shift", user=editor, method="PUT", body={
            "unit": "PST", "date": current["date"], "shift": current["shift"], "revision": current["revision"],
            "volumes": {"USINA": 20, "401": 9},
        })
        self.assertEqual(saved["status"], 200, saved["body"])

        only_rain = {key: {"view": False, "edit": False} for key in (spec["key"] for spec in MODULES)}
        only_rain["field_rain"] = {"view": True, "edit": False}
        self.assertEqual(landing_page(only_rain, {"enabled": False, "units": []}), "/ctt/chuva")

    def test_users_screen_lists_the_rain_permission_in_ctt(self):
        page = self.request("/usuarios", user=self.admin)["body"]
        self.assertEqual(page.count('data-module-view="field_rain"'), 2)
        self.assertEqual(page.count('data-module-edit="field_rain"'), 2)
        ctt = page.split('data-permission-panel="ctt"', 1)[1].split("</section>", 1)[0]
        self.assertIn("Chuva CTT", ctt)
        self.assertTrue(re.search(r"Posição de Campo, Sacarose, Chuva CTT e Equipamentos", page))


if __name__ == "__main__":
    unittest.main()
