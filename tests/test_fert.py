"""Fertirrigação do Polo SP: painel, plano da frente, frota (situação e histórico), troca de CV
só com a mesma recomendação, vazão e recomendação da O.S. e raio por base."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.models import database as db
from backend.models import production
from backend.models import service_orders
from backend.models.production import fert
from backend.models.production.fert.sources import save_sector_radius
from backend.models.module_access import write_module_access
from backend.models.storage import auth_connection, connection
from tests.test_service_orders import xlsx

DAY = "2026-11-27"
COLUMNS = ["CD_UNIMED", "QT_RECURSO", "DE_COMPO", "CCUSTO_TRATOS"]


def order(number, sector, products, opened_on="2026-11-20"):
    """O.S. de fertirrigação com os componentes (como o SELECT do PIMS com a recomendação)."""
    return {"number": number, "sector": sector, "operation": "509", "operation_name": "FERTIRRIGACAO LOCALIZADA",
            "plots": ["1", "2"], "opened_on": opened_on, "columns": COLUMNS,
            "rows": [{"CD_UNIMED": unit, "QT_RECURSO": quantity, "DE_COMPO": name, "CCUSTO_TRATOS": "TRATOS SOQUEIRA"}
                     for name, quantity, unit in products]}


SAME = [("FERTILIZANTE LIQUEFERTIL", "35", "M3"), ("FERTILIZANTE FEVL 10.00.06+MIX", "670", "L")]
OTHER = [("FERTILIZANTE LIQUEFERTIL", "30", "M3"), ("FERTILIZANTE FEVL 14.00.00+B,ZN", "340", "L")]


class FertTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        for name, value in {
            "DATA_DIR": root, "AUTH_DB_PATH": root / "usuarios.db",
            "OPERATIONS_DB_PATH": root / "dados.db", "LEGACY_DB_PATH": root / "legacy.db",
        }.items():
            patcher = patch.object(config, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        db.init_db()
        self.admin = db.create_or_update_admin("Admin", "Admin-pass-42")
        self.user = db.create_user(
            "Analista", "Analyst-pass-42", role="analyst", base_unit="NRD",
            production_access={"enabled": True, "permissions": {"fill": True}, "units": ["NRD"]},
        )
        self.viewer = db.create_user(
            "Consulta", "Viewer-pass-42", role="analyst", base_unit="NRD",
            production_access={"enabled": True, "permissions": {"fill": False}, "units": ["NRD"]},
        )
        # Módulo Fertirrigação (tela de Usuários): o analista edita, o consulta só vê.
        self.grant_fert(self.user["id"], edit=True)
        self.grant_fert(self.viewer["id"], edit=False)
        group = production.list_catalog(self.admin["id"], include_inactive=True)["groups"][0]
        self.fronts = [production.save_service_front(self.admin["id"], {
            "name": name, "group_id": group["id"], "display_style": "front", "units": ["NRD"]})
            for name in ("FT.54", "FT.56", "FT.57", "PREPARO 01")]
        self.status = production.list_statuses(self.admin["id"])["statuses"][0]["code"]
        for front, sector, operation in ((self.fronts[0], "3335", "509"), (self.fronts[1], "870", "509"),
                                         (self.fronts[2], "3803", "509"), (self.fronts[3], "4000", "338")):
            production.save_items_sheet(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "rows": [
                {"service_front_id": front["id"], "sector": sector, "status": self.status, "operation": operation}]})
        # FT.54 e FT.57 com a mesma recomendação; FT.56 com outra.
        service_orders.import_service_orders(self.admin["id"], "NRD", [
            order("332553", "3335", SAME), order("330537", "3803", SAME), order("330133", "870", OTHER),
            order("300000", "3335", OTHER, opened_on="2026-10-01"),  # O.S. antiga do setor: não vale
        ])
        with connection() as conn:
            for sector, base, radius, farm in (("3335", "SANTA CRUZ", 42, "EL SHADDAI"), ("870", "BIE", 55.84, "OSCAR ANTUNE"),
                                               ("870", "SANTA CRUZ", 44.98, "OSCAR ANTUNE")):
                save_sector_radius(conn, sector, base, radius, self.admin["id"], farm=farm)

    @staticmethod
    def grant_fert(user_id, *, view=True, edit=False):
        with auth_connection() as conn:
            write_module_access(conn, user_id, {"fert": {"view": view, "edit": edit}})

    BUSY, FREE, WET, STOPPED = "EM ATIVIDADE", "AGUARDANDO ATIVIDADE", "SOLO ÚMIDO / TESTE", "PARADO / CRÍTICO"

    def equipment(self, kind, prefix, **extra):
        return fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": kind, "prefix": prefix,
                                                          "work_date": DAY, **extra})["id"]

    def crew(self, index):
        """Trator da frente (CV só entra em frente com ao menos 1 trator na conta)."""
        self._crew = getattr(self, "_crew", {})
        if index not in self._crew:
            self._crew[index] = self.equipment("tractor", f"T{index}")
        return self._crew[index]

    def plan(self, index, **extra):
        if extra.get("trucks") and "tractors" not in extra:
            extra["tractors"] = [self.crew(index)]
        return fert.save_fert_plan(self.user["id"], {"unit_code": "NRD", "work_date": DAY,
                                                     "service_front_id": self.fronts[index]["id"], **extra})

    def overview(self, day=DAY):
        return fert.fert_overview(self.user["id"], "NRD", day)

    def front(self, overview, index):
        return next(item for item in overview["fronts"] if item["service_front_id"] == self.fronts[index]["id"])

    def test_dispatch_lock_blocks_new_sends_and_recovers_when_equipment_returns(self):
        tractor = self.crew(0)
        first, second = [self.equipment("truck", prefix) for prefix in ("612", "615")]
        self.plan(0, tractors=[tractor], trucks=[first])
        lock = {"unit_code": "NRD", "work_date": DAY, "service_front_id": self.fronts[0]["id"], "locked": True}
        with self.assertRaises(PermissionError):
            fert.save_fert_front_lock(self.viewer["id"], lock)
        self.assertTrue(fert.save_fert_front_lock(self.user["id"], lock)["locked"])
        overview = self.overview()
        self.assertTrue(self.front(overview, 0)["dispatch_locked"])
        self.assertFalse(self.front(overview, 1)["dispatch_locked"])
        with self.assertRaisesRegex(ValueError, "bloqueada para novos envios"):
            self.allocate(second, 0)
        with self.assertRaisesRegex(ValueError, "bloqueada para novos envios"):
            self.plan(0, tractors=[tractor], trucks=[first, second])
        self.assertTrue(self.stage(first, "unloading")["changed"])
        self.assertTrue(self.stage(first, "empty")["changed"])
        last_dispatch = self.front(self.overview(), 0)["last_sent_at"]
        self.assertTrue(self.stage(first, "refueling")["changed"])
        overview = self.overview()
        self.assertEqual(self.front(overview, 0)["last_sent_at"], last_dispatch)
        self.assertEqual(next(item for item in overview["equipment"] if item["id"] == first)["cycle_stage"], "refueling")
        with self.assertRaisesRegex(ValueError, "bloqueada para novos envios"):
            self.stage(first, "loaded")

        for kind, equipment, status in (("tractor", tractor, self.STOPPED), ("truck", first, self.WET)):
            fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "kind": kind, "status": status},
                                     equipment_id=equipment, partial=True)
        self.assertTrue(self.front(self.overview(), 0)["dispatch_stopped"])
        fert.save_fert_front_lock(self.user["id"], {**lock, "locked": False})
        with self.assertRaisesRegex(ValueError, "todos os equipamentos estão fora de operação"):
            self.allocate(second, 0)
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "kind": "tractor", "status": self.BUSY},
                                 equipment_id=tractor, partial=True)
        self.assertFalse(self.front(self.overview(), 0)["dispatch_stopped"])
        self.assertTrue(self.allocate(second, 0)["ok"])

    def test_overview_dimensions_the_fert_fronts_like_the_spreadsheet(self):
        tractors = [self.equipment("tractor", prefix) for prefix in ("846", "847", "1056")]
        trucks = [self.equipment("truck", prefix, capacity_m3=53) for prefix in ("612", "615")]
        self.plan(0, tractors=tractors, trucks=trucks)
        overview = self.overview()
        # Só as frentes com operação 509/524 (a PREPARO 01, com 338, fica fora).
        self.assertEqual({item["name"] for item in overview["fronts"]}, {"FT.54", "FT.56", "FT.57"})
        ft54 = self.front(overview, 0)
        self.assertEqual((ft54["flow_m3_ha"], ft54["flow_source"]), (35.0, "O.S."))
        self.assertEqual((ft54["base"], ft54["radius_km"]), ("SANTA CRUZ", 42.0))
        self.assertEqual(ft54["orders"]["tratos"], "TRATOS SOQUEIRA")
        # Recomendação: a da O.S. mais recente do setor.
        self.assertEqual(ft54["orders"]["recommendation"],
                         ["FERTILIZANTE FEVL 10.00.06+MIX = 670 L", "FERTILIZANTE LIQUEFERTIL = 35 M3"])
        self.assertEqual(ft54["orders"]["flow_m3_ha"], 35.0)
        # Mesmos números da planilha (FT.54): 68,709 ha/dia, ciclo 3,7006 h e 7 CVs, com 2 alocados.
        self.assertAlmostEqual(ft54["calc"]["yield_ha"], 68.709, places=9)
        self.assertAlmostEqual(ft54["calc"]["cycle_h"], 3.7005820921075152, places=9)
        self.assertEqual((ft54["calc"]["trucks_needed"], ft54["calc"]["trucks"], ft54["calc"]["balance"]), (7, 2, -5))
        # Bases: as da unidade (com o raio quando a tabela tem) e as do raio importado.
        ft56 = self.front(overview, 1)
        self.assertEqual([(item["base"], item["radius_km"]) for item in ft56["base_options"]],
                         [("SANTA CRUZ", 44.98), ("BIÉ", 55.84), ("CASA BRANCA", None), ("RAPOSO", None), ("USINA", None)])
        # Setor com duas bases com raio: não escolhe sozinho (raio pendente).
        self.assertEqual((ft56["base"], ft56["radius_km"], ft56["calc"]["trucks_needed"]), ("", None, None))
        self.assertEqual(overview["totals"]["incomplete"], 2)
        # "BIÉ" com acento é a mesma base "BIE" da tabela de raio.
        self.plan(1, params={"base": "BIÉ", "flow_m3_ha": 30})
        ft56 = self.front(self.overview(), 1)
        self.assertEqual((ft56["radius_km"], ft56["flow_m3_ha"], ft56["flow_source"]), (55.84, 30.0, "plano"))
        # Base sem raio na tabela: raio digitado no plano.
        self.plan(2, params={"base": "CASA BRANCA", "radius_km": 44.2})
        self.assertEqual(self.front(self.overview(), 2)["radius_km"], 44.2)

    def test_cv_moves_only_between_fronts_with_the_same_recommendation(self):
        trucks = [self.equipment("truck", prefix) for prefix in ("612", "615")]
        self.plan(0, trucks=trucks)
        # Mesma recomendação (FT.54 → FT.57): o analista leva o CV direto, sem tirar de lá antes.
        self.assertEqual(self.plan(2, trucks=[trucks[0]])["moved"], 1)
        overview = self.overview()
        self.assertEqual((self.front(overview, 0)["trucks"], self.front(overview, 2)["trucks"]), ([trucks[1]], [trucks[0]]))
        # Recomendação diferente (FT.57 → FT.56): não muda.
        with self.assertRaisesRegex(ValueError, "612 não pode ir da FT.57 para a FT.56: a recomendação é diferente"):
            self.plan(1, trucks=[trucks[0]])
        # Histórico do dia: alocação e troca, com o analista.
        events = [(item["prefix"], item["action"], item["detail"], item["user"]) for item in self.overview()["events"]]
        self.assertIn(("612", "move", "FT.54 → FT.57", "Analista"), events)
        self.assertIn(("615", "allocate", "Alocado na FT.54", "Analista"), events)
        # Situação automática: alocado vira "operando"; ao sair da frente, "disponível".
        status = {item["prefix"]: item["status"] for item in self.overview()["equipment"] if item["kind"] == "truck"}
        self.assertEqual(status, {"612": self.BUSY, "615": self.BUSY})
        self.plan(0, trucks=[])
        self.assertEqual({item["prefix"]: item["status"] for item in self.overview()["equipment"]}["615"], self.FREE)

    def test_status_changes_remove_from_the_front_and_carry_over(self):
        trucks = [self.equipment("truck", prefix) for prefix in ("612", "615")]
        workshop = self.equipment("truck", "621", status=self.STOPPED, notes="PMEU")
        self.plan(0, trucks=trucks)
        with self.assertRaisesRegex(ValueError, "621 está em parado"):
            self.plan(0, trucks=trucks + [workshop])
        # Sem plano no dia seguinte, a frente usa o último plano salvo (copiado).
        ft54 = self.front(self.overview("2026-11-28"), 0)
        self.assertEqual((ft54["trucks"], ft54["plan_carried"], ft54["plan_date"]), (trucks, True, DAY))
        # CV que vai para "Solo úmido" (fora de operação) sai da frente no dia, com registro de quem mudou.
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck", "prefix": "615",
                                                   "status": self.WET, "work_date": DAY}, equipment_id=trucks[1])
        overview = self.overview()
        self.assertEqual(self.front(overview, 0)["trucks"], [trucks[0]])
        cv = next(item for item in overview["equipment"] if item["prefix"] == "615")
        self.assertEqual((cv["status"], cv["status_name"], cv["working"], cv["status_changed_by"], cv["front"]),
                         (self.WET, "Solo úmido", False, "Analista", None))
        self.assertEqual(cv["parked_front_id"], ft54["service_front_id"])
        self.assertIsNone(next(item for item in overview["equipment"] if item["id"] == workshop)["parked_front_id"])
        self.assertEqual((overview["fleet"]["truck"]["by_status"][self.WET], overview["fleet"]["truck"]["out"]), (1, 2))  # + o 621 parado
        self.assertIn(self.WET, [item["code"] for item in overview["statuses"]])
        details = [item["detail"] for item in overview["events"] if item["prefix"] == "615"]
        self.assertIn("Em atividade → Solo úmido", details)
        self.assertIn("Saiu da FT.54 (solo úmido)", details)
        stopped = fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck", "status": self.STOPPED,
                                                            "work_date": DAY}, equipment_id=trucks[1], partial=True)
        self.assertEqual(stopped["parked_front_id"], cv["parked_front_id"])
        back = fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck", "status": self.FREE,
                                                         "work_date": DAY}, equipment_id=trucks[1], partial=True)
        self.assertIsNone(back["parked_front_id"])
        with self.assertRaisesRegex(ValueError, "621 está em parado"):
            self.allocate(workshop, 0)
        released = fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck",
                                                             "status": self.FREE, "work_date": DAY}, equipment_id=workshop, partial=True)
        self.assertEqual((released["working"], released["notes"]), (True, "PMEU"))
        self.assertTrue(self.allocate(workshop, 0)["ok"])

    def test_gas_cv_level_and_trips(self):
        # CV a gás na FT.54 (raio 42 km): consumo por viagem = 42 × 0,85% = 35,7% do tanque.
        gas = self.equipment("truck", "603", fuel="gas", gas_level_pct="80")
        diesel = self.equipment("truck", "612")
        self.plan(0, trucks=[gas, diesel])
        overview = self.overview()
        ft54 = self.front(overview, 0)
        self.assertAlmostEqual(ft54["gas_pct_per_trip"], 35.7, places=9)
        cvs = {item["prefix"]: item for item in overview["equipment"]}
        self.assertEqual((cvs["603"]["fuel"], cvs["603"]["gas_level_pct"], cvs["603"]["gas_trips"]), ("gas", 80.0, 2))
        self.assertEqual((cvs["612"]["fuel"], cvs["612"]["gas_trips"]), ("diesel", None))
        # O analista atualiza o gás (e só o gás: situação e combustível ficam como estão).
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck", "prefix": "603",
                                                   "status": self.BUSY, "gas_level_pct": "30", "work_date": DAY}, equipment_id=gas)
        overview = self.overview()
        cv = next(item for item in overview["equipment"] if item["prefix"] == "603")
        self.assertEqual((cv["fuel"], cv["gas_level_pct"], cv["gas_trips"], cv["gas_updated_by"]), ("gas", 30.0, 0, "Analista"))
        self.assertIn(("603", "gas", "Gás 80% → 30%"), [(e["prefix"], e["action"], e["detail"]) for e in overview["events"]])
        # Consumo informado no plano (planilha: FT.54 = 39% por viagem) vale no lugar da estimativa.
        self.plan(0, trucks=[gas, diesel], params={"gas_pct_per_trip": 39})
        self.assertEqual(self.front(self.overview(), 0)["gas_pct_per_trip"], 39.0)
        for bad in ("120", "-1", "abc"):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "% do tanque"):
                fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "truck", "prefix": "603",
                                                           "gas_level_pct": bad}, equipment_id=gas)

    def test_registry_edit_and_operational_edit_preserve_each_others_fields(self):
        truck = self.equipment("truck", "603", fuel="gas", capacity_m3="54", notes="Oficial", gas_level_pct=80,
                               gas_tank={"capacity": "120,5", "unit": "kg"})
        self.plan(0, trucks=[truck])
        context = {"unit_code": "NRD", "work_date": DAY, "kind": "truck"}
        def edit(**changes):
            return fert.save_fert_equipment(self.user["id"], {**context, **changes}, equipment_id=truck, partial=True)

        operation = edit(gas_level_pct=62.5, status=self.BUSY)
        self.assertEqual(operation["gas_tank"], {"capacity": 120.5, "unit": "kg"})
        registered = edit(prefix="635", capacity_m3="55", notes="Revisado")
        self.assertEqual((registered["prefix"], registered["capacity_m3"], registered["notes"]), ("635", 55.0, "Revisado"))
        self.assertEqual((registered["fuel"], registered["gas_level_pct"], registered["status"]), ("gas", 62.5, self.BUSY))
        refreshed = edit(gas_level_pct=41)
        self.assertEqual((refreshed["prefix"], refreshed["capacity_m3"], refreshed["notes"]), ("635", 55.0, "Revisado"))
        changed_tank = edit(gas_tank={"capacity": 80, "unit": "nm3"})
        self.assertEqual(changed_tank["gas_tank"], {"capacity": 80.0, "unit": "nm3"})
        self.assertEqual(changed_tank["gas_level_pct"], 41.0)
        with self.assertRaisesRegex(ValueError, "capacidade de biometano"):
            edit(gas_tank={"capacity": "inf", "unit": "kg"})
        self.assertIsNone(edit(gas_tank=None)["gas_tank"])
        self.assertEqual(self.front(self.overview(), 0)["trucks"], [truck])

    def test_ha_per_hour_is_always_the_typed_one(self):
        # Como na planilha: rendimento = horas × tratores × ha/hora digitado (6,19 de padrão). O antigo
        # "ha/hora pela velocidade" saiu: um plano gravado com ele usa o ha/hora digitado.
        tractors = [self.equipment("tractor", prefix) for prefix in ("846", "847", "1056")]
        self.plan(0, tractors=tractors, params={"ha_mode": "speed", "spacing": "combinado"})
        ft54 = self.front(self.overview(), 0)
        self.assertAlmostEqual(ft54["calc"]["yield_ha"], 3.7 * 3 * 6.19, places=9)
        self.assertNotIn("ha_mode", ft54)
        self.plan(0, tractors=tractors, params={"ha_per_hour": "7"})
        self.assertAlmostEqual(self.front(self.overview(), 0)["calc"]["yield_ha"], 3.7 * 3 * 7, places=9)

    def test_tractor_status_stays_in_front_and_drives_the_count(self):
        # Trator da equipe que vai para a oficina continua na frente, mas sai da conta (rendimento,
        # volume e CVs necessários); volta a contar quando volta a operar.
        tractors = [self.equipment("tractor", prefix) for prefix in ("846", "847", "1056")]
        truck = self.equipment("truck", "612")
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_000):
            self.plan(0, tractors=tractors, trucks=[truck])
        initial = self.front(self.overview(), 0)
        full = initial["calc"]

        def status(item_id, value):
            return fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "tractor",
                                                               "status": value, "work_date": DAY}, equipment_id=item_id, partial=True)

        status(tractors[0], self.STOPPED)
        ft54 = self.front(self.overview(), 0)
        self.assertEqual(ft54["tractors"], tractors)
        self.assertEqual(ft54["calc"]["tractors"], 2)
        self.assertAlmostEqual(ft54["calc"]["yield_ha"], full["yield_ha"] * 2 / 3, places=9)
        self.assertLessEqual(ft54["calc"]["trucks_needed"], full["trucks_needed"])
        self.assertAlmostEqual(ft54["calc"]["interval_min"], full["interval_min"] * 3 / 2, places=9)
        self.assertEqual(ft54["last_sent_at"], initial["last_sent_at"])
        self.assertEqual(ft54["next_send_at"], int(1_000_000 + ft54["calc"]["interval_min"] * 60))
        self.assertGreater(ft54["next_send_at"], initial["next_send_at"])
        status(tractors[0], self.BUSY)
        self.assertEqual(self.front(self.overview(), 0)["calc"], full)
        status(tractors[2], self.WET)
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["tractors"], ft54["calc"]["tractors"]), (tractors, 2))
        # "Aguardando atividade" conta (grupo Aguardando); status novo segue o grupo do cadastro.
        status(tractors[2], self.FREE)
        self.assertEqual(self.front(self.overview(), 0)["calc"]["tractors"], 3)
        code = production.save_status(self.admin["id"], {"name": "Oficina", "style_key": "stopped", "position": 9})["code"]
        status(tractors[2], code)
        overview = self.overview()
        tractor = next(item for item in overview["equipment"] if item["id"] == tractors[2])
        self.assertEqual((tractor["status_name"], tractor["working"], self.front(overview, 0)["calc"]["tractors"]), ("Oficina", False, 2))
        self.assertTrue(tractor["in_maintenance"])
        for tractor_id in tractors[:2]:
            status(tractor_id, self.STOPPED)
        overview = self.overview()
        self.assertFalse(any(item["in_maintenance"] for item in overview["equipment"] if item["id"] in tractors[:2]))
        stopped = self.front(overview, 0)
        self.assertEqual(stopped["calc"]["tractors"], 0)
        self.assertIsNone(stopped["calc"]["interval_min"])
        self.assertIsNone(stopped["next_send_at"])

    def test_week_plan_projects_trucks_and_radius(self):
        tractors = [self.equipment("tractor", prefix) for prefix in ("846", "847", "1056")]
        self.plan(0, tractors=tractors)
        self.plan(1, params={"base": "SANTA CRUZ", "flow_m3_ha": 30})
        tomorrow = "2026-11-28"
        # Amanhã a FT.54 vai para o setor 870 (base Santa Cruz: 44,98 km); a vazão vem da O.S. (30).
        fert.save_fert_week(self.user["id"], {"unit_code": "NRD", "work_date": tomorrow,
                                              "service_front_id": self.fronts[0]["id"], "sector": "870"})
        week = self.overview()["week"]
        self.assertEqual(week["days"][:2], [DAY, tomorrow])
        self.assertEqual(week["budget_radius_km"], 30.0)
        row = next(item for item in week["rows"] if item["name"] == "FT.54")
        today, next_day = row["cells"][DAY], row["cells"][tomorrow]
        self.assertEqual((today["sector"], today["saved"], today["trucks_needed"]), ("3335", False, 7))  # hoje = o lançado
        self.assertEqual((next_day["sector"], next_day["farm"], next_day["radius_km"], next_day["flow_m3_ha"], next_day["tractors"]),
                         ("870", "OSCAR ANTUNE", 44.98, 30.0, 3))
        # CVs do dia seguinte pela mesma conta (30 m³/ha, 44,98 km).
        from backend.services.fert_dimensioning import calculate
        expected = calculate(tractors=3, trucks=0, flow_m3_ha=30, radius_km=44.98)["trucks_needed"]
        self.assertEqual(next_day["trucks_needed"], expected)
        # Raio planejado de hoje: média dos raios ponderada pela vazão (FT.54 42 km/35; FT.56 44,98 km/30).
        self.assertAlmostEqual(week["totals"][DAY]["planned_radius_km"], (42 * 35 + 44.98 * 30) / 65, places=9)
        self.assertAlmostEqual(week["totals"][DAY]["radius_difference_km"], (42 * 35 + 44.98 * 30) / 65 - 30, places=9)
        fert.save_fert_settings(self.user["id"], {"unit_code": "NRD", "budget_radius_km": "40"})
        self.assertEqual(self.overview()["week"]["budget_radius_km"], 40.0)
        # Setor vazio apaga o dia.
        fert.save_fert_week(self.user["id"], {"unit_code": "NRD", "work_date": tomorrow,
                                              "service_front_id": self.fronts[0]["id"], "sector": ""})
        row = next(item for item in self.overview()["week"]["rows"] if item["name"] == "FT.54")
        self.assertNotIn(tomorrow, row["cells"])
        with self.assertRaisesRegex(ValueError, "tratores"):
            fert.save_fert_week(self.user["id"], {"unit_code": "NRD", "work_date": tomorrow,
                                                  "service_front_id": self.fronts[0]["id"], "sector": "870", "tractors": 99})

    def entry(self, index, sector, operation):
        production.save_items_sheet(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "rows": [
            {"service_front_id": self.fronts[index]["id"], "sector": sector, "status": self.status, "operation": operation}]})

    def test_recommendation_comes_from_the_order_of_the_front_operation(self):
        # Setor 3335 com O.S. 509 e uma 524 mais nova, de outra recomendação.
        newer_524 = {**order("340000", "3335", OTHER, opened_on="2026-11-25"), "operation": "524"}
        service_orders.import_service_orders(self.admin["id"], "NRD", [
            order("332553", "3335", SAME), order("330537", "3803", SAME), order("330133", "870", OTHER), newer_524])
        same = ["FERTILIZANTE FEVL 10.00.06+MIX = 670 L", "FERTILIZANTE LIQUEFERTIL = 35 M3"]
        other = ["FERTILIZANTE FEVL 14.00.00+B,ZN = 340 L", "FERTILIZANTE LIQUEFERTIL = 30 M3"]
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["orders"]["orders"], ft54["orders"]["recommendation"], ft54["flow_m3_ha"]),
                         (["332553"], same, 35.0))
        # A frente passa a lançar 524: vale a O.S. 524.
        self.entry(0, "3335", "524")
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["orders"]["orders"], ft54["orders"]["recommendation"], ft54["flow_m3_ha"]),
                         (["340000"], other, 30.0))

    def test_front_out_of_fert_does_not_hold_its_equipment(self):
        truck = self.equipment("truck", "612")
        self.plan(0, trucks=[truck])
        # FT.54 sai da fertirrigação (lançou 338): o CV aparece livre e vai para a FT.56, mesmo com
        # outra recomendação, sem conferência e sem ficar nas duas frentes.
        self.entry(0, "3335", "338")
        self.assertIsNone(next(item for item in self.overview()["equipment"] if item["id"] == truck)["front"])
        self.assertEqual(self.plan(1, trucks=[truck])["moved"], 0)
        self.entry(0, "3335", "509")
        overview = self.overview()
        self.assertEqual((self.front(overview, 0)["trucks"], self.front(overview, 1)["trucks"]), ([], [truck]))

    def test_fronts_come_from_the_field_position(self):
        # Frentes da Posição de Campo: grupo de fertirrigação (sem operação lançada) e operação padrão
        # 509 no cadastro também entram.
        groups = production.list_catalog(self.admin["id"], include_inactive=True)["groups"]
        group = next((item for item in groups if "FERT" in item["name"].upper()), None) or             production.save_group(self.admin["id"], {"name": "Fert NRD", "position": 9})
        by_group = production.save_service_front(self.admin["id"], {
            "name": "FT.60", "group_id": group["id"], "display_style": "front", "units": ["NRD"]})
        other_group = production.list_catalog(self.admin["id"], include_inactive=True)["groups"][0]
        by_default = production.save_service_front(self.admin["id"], {
            "name": "FT.61", "group_id": other_group["id"], "display_style": "front", "units": ["NRD"],
            "default_operations": "509"})
        production.save_items_sheet(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "rows": [
            {"service_front_id": by_group["id"], "sector": "3803", "status": self.status, "operation": ""},
            {"service_front_id": by_default["id"], "sector": "3335", "status": self.status, "operation": ""}]})
        fronts = {item["name"]: item for item in self.overview()["fronts"]}
        self.assertEqual(set(fronts), {"FT.54", "FT.56", "FT.57", "FT.60", "FT.61"})
        self.assertEqual((fronts["FT.60"]["orders"]["orders"], fronts["FT.60"]["flow_m3_ha"]), (["330537"], 35.0))
        self.assertEqual((fronts["FT.61"]["orders"]["orders"][0], fronts["FT.61"]["fert_operations"]), ("332553", ["509"]))

    def test_orders_imported_with_another_unit_selected_still_count(self):
        # A base de O.S. é uma só: importar com PPT selecionado substitui a base de todas as unidades.
        service_orders.import_service_orders(self.admin["id"], "PPT", [order("332553", "3335", SAME)])
        self.assertEqual(self.front(self.overview(), 0)["orders"]["orders"], ["332553"])

    def test_typed_radius_belongs_to_the_sector_and_base(self):
        # Raio digitado no plano fica no setor + base: vale nos próximos dias e a correção atualiza o
        # mesmo setor + base (sem mexer no raio dos outros setores).
        self.plan(2, params={"base": "CASA BRANCA", "radius_km": 44.2})
        self.assertEqual(self.front(self.overview("2026-11-28"), 2)["radius_km"], 44.2)
        self.plan(2, params={"base": "CASA BRANCA", "radius_km": 45})
        overview = self.overview()
        self.assertEqual((self.front(overview, 2)["radius_km"], self.front(overview, 0)["radius_km"]), (45.0, 42.0))
        # A frente que muda de setor não leva o raio do setor anterior.
        self.plan(1, params={"base": "CASA BRANCA", "radius_km": 50})
        self.assertEqual(self.front(self.overview(), 1)["radius_km"], 50.0)
        self.entry(1, "3335", "509")
        ft56 = self.front(self.overview(), 1)
        self.assertEqual((ft56["sector"], ft56["base"], ft56["radius_km"]), ("3335", "CASA BRANCA", None))

    def test_pims_select_file_feeds_the_fert_panel(self):
        # Arquivo com as colunas do docs/select-os-fertirrigacao.sql: uma linha por talhão × componente
        # nas O.S. de fertirrigação, e a O.S. de outra operação sem componentes (colunas vazias).
        from backend.services.service_order_import import parse_service_order_file
        header = ["SECAO", "SETOR", "TALHAO", "NO_OS", "OPERACAO", "DESCRICAO_OPERACAO", "CCUSTO", "CCUSTO_TRATOS",
                  "DT_ABERTURA_OS", "CD_COMPO", "DE_COMPO", "QT_RECURSO", "CD_UNIMED", "RESERVA"]
        rows = [header]
        for plot in ("1", "2"):
            rows += [
                ["3", "3335", plot, "400001", "509", "FERTIRRIGACAO LOCALIZADA", "305121", "TRATOS SOQUEIRA", "27/11/2026",
                 "140517", "FERTILIZANTE LIQUEFERTIL", "33", "M3", "RESERVA 12"],
                ["3", "3335", plot, "400001", "509", "FERTIRRIGACAO LOCALIZADA", "305121", "TRATOS SOQUEIRA", "27/11/2026",
                 "507", "FERTILIZANTE FEVL 14.00.00+MIX", "380", "L", "RESERVA 12"],
            ]
        rows.append(["4", "4000", "7", "400002", "338", "PLANTIO MECANIZADO", "305116", "PLANTIO", "27/11/2026",
                     "", "", "", "", ""])
        parsed = parse_service_order_file(xlsx(rows), "select-pims.xlsx")
        service_orders.import_service_orders(self.admin["id"], "NRD", parsed["records"], filename="select-pims.xlsx")
        ft54 = self.front(self.overview(), 0)
        # A frente passa a usar a O.S. nova sozinha: vazão, recomendação, tratos e talhões.
        self.assertEqual((ft54["orders"]["orders"], ft54["flow_m3_ha"], ft54["flow_source"]), (["400001"], 33.0, "O.S."))
        self.assertEqual(ft54["orders"]["recommendation"],
                         ["FERTILIZANTE FEVL 14.00.00+MIX = 380 L", "FERTILIZANTE LIQUEFERTIL = 33 M3"])
        self.assertEqual((ft54["orders"]["tratos"], ft54["orders"]["plots"]), ("TRATOS SOQUEIRA", ["1", "2"]))
        # A O.S. da outra operação continua importada (conferência da Produção não muda).
        listing = service_orders.list_service_orders(self.admin["id"], "NRD", summary=True)
        self.assertEqual({order["number"] for order in listing["orders"]}, {"400001", "400002"})

    def test_permissions_units_and_validation(self):
        with self.assertRaises(PermissionError):
            fert.save_fert_equipment(self.viewer["id"], {"unit_code": "NRD", "kind": "truck", "prefix": "700"})
        with self.assertRaisesRegex(ValueError, "Polo SP"):
            fert.fert_overview(self.admin["id"], "PST", DAY)
        self.assertEqual(fert.fert_overview(self.viewer["id"], "NRD", DAY)["permissions"], {"edit": False, "configure_cycle": False})
        self.equipment("truck", "612")
        with self.assertRaisesRegex(ValueError, "O CV 612 já está cadastrado"):
            self.equipment("truck", "612")
        with self.assertRaisesRegex(ValueError, "Situação inválida"):
            self.equipment("truck", "613", status="voando")
        for bad in ({"trucks": [True]}, {"trucks": "612"}, {"params": {"hours": 99}}, {"params": "x"}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.plan(0, **bad)

    def allocate(self, equipment_id, index=None):
        target = index is not None and next((item for item in self.overview()["fronts"]
                                             if item["service_front_id"] == self.fronts[index]["id"]), None)
        if target and not target["calc"]["tractors"]:
            fert.allocate_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY,
                                                           "equipment_id": self.crew(index), "service_front_id": self.fronts[index]["id"]})
        return fert.allocate_fert_equipment(self.user["id"], {
            "unit_code": "NRD", "work_date": DAY, "equipment_id": equipment_id,
            "service_front_id": None if index is None else self.fronts[index]["id"]})

    def test_dispatch_reactivates_a_stopped_cv_only_after_a_valid_allocation(self):
        truck = self.equipment("truck", "612")
        self.plan(0, trucks=[truck])
        stopped = fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "kind": "truck",
                                                            "status": self.STOPPED}, equipment_id=truck, partial=True)
        self.assertEqual(stopped["parked_front_id"], self.fronts[0]["id"])
        payload = {"unit_code": "NRD", "work_date": DAY, "equipment_id": truck,
                   "service_front_id": self.fronts[1]["id"]}
        with self.assertRaisesRegex(ValueError, "não tem trator"):
            fert.allocate_fert_equipment(self.user["id"], {**payload, "reactivate": True})
        item = next(entry for entry in self.overview()["equipment"] if entry["id"] == truck)
        self.assertEqual((item["status"], item["front"], item["parked_front_id"]), (self.STOPPED, None, stopped["parked_front_id"]))

        self.plan(1, tractors=[self.crew(1)])
        with self.assertRaisesRegex(ValueError, "612 está em parado"):
            fert.allocate_fert_equipment(self.user["id"], payload)
        fert.allocate_fert_equipment(self.user["id"], {**payload, "reactivate": True})
        overview = self.overview()
        item = next(entry for entry in overview["equipment"] if entry["id"] == truck)
        self.assertEqual((item["status"], item["cycle_stage"], item["parked_front_id"]), (self.BUSY, "loaded", None))
        self.assertEqual(self.front(overview, 1)["trucks"], [truck])
        self.assertTrue(any(event["prefix"] == "612" and event["detail"] == "Parado → Em atividade" for event in overview["events"]))

    def test_dispatch_board_allocates_moves_and_releases(self):
        truck = self.equipment("truck", "612")
        self.plan(0, params={"base": "SANTA CRUZ", "hours": 5})
        # Arrastar do "Disponíveis" para a FT.54: aloca sem mexer na base e nos parâmetros da frente.
        self.allocate(truck, 0)
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["trucks"], ft54["base"], ft54["params"]["hours"]), ([truck], "SANTA CRUZ", 5))
        # Para a FT.57 (mesma receita) muda de frente; para a FT.56 (outra receita) não.
        self.assertEqual(self.allocate(truck, 2)["moved"], 1)
        with self.assertRaisesRegex(ValueError, "a recomendação é diferente"):
            self.allocate(truck, 1)
        # Arrastar de volta para "Disponíveis" libera o CV.
        self.assertTrue(self.allocate(truck)["released"])
        overview = self.overview()
        item = next(entry for entry in overview["equipment"] if entry["id"] == truck)
        self.assertEqual((self.front(overview, 2)["trucks"], item["front"], item["status"]), ([], None, self.FREE))
        with self.assertRaisesRegex(ValueError, "já está disponível"):
            self.allocate(truck)
        with self.assertRaisesRegex(ValueError, "não está com fertirrigação"):
            self.allocate(truck, 3)

    def test_front_uses_the_chosen_service_order(self):
        # Setor 3335 com duas O.S. abertas (como na planilha, a O.S. é escolhida por frente): sem
        # escolha vale a mais recente; escolhida, recomendação, vazão, talhões e receita são só dela.
        service_orders.import_service_orders(self.admin["id"], "NRD", [
            order("332553", "3335", SAME), order("330537", "3803", SAME), order("330133", "870", OTHER),
            {**order("300000", "3335", OTHER, opened_on="2026-10-01"), "plots": ["7", "8"]},
        ])
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["orders"]["order"], ft54["orders"]["orders"], ft54["flow_m3_ha"], ft54["orders"]["plots"]),
                         ("332553", ["332553", "300000"], 35.0, ["1", "2"]))
        self.assertEqual([option["order"] for option in ft54["orders"]["options"]], ["332553", "300000"])
        self.plan(0, params={"base": "SANTA CRUZ", "order_number": "300000"})
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["orders"]["order"], ft54["flow_m3_ha"], ft54["orders"]["plots"]), ("300000", 30.0, ["7", "8"]))
        self.assertEqual(ft54["orders"]["recommendation"],
                         ["FERTILIZANTE FEVL 14.00.00+B,ZN = 340 L", "FERTILIZANTE LIQUEFERTIL = 30 M3"])
        # A receita da O.S. escolhida vale na troca de CV: agora a FT.54 recebe o CV da FT.56.
        truck = self.equipment("truck", "612")
        self.plan(1, trucks=[truck])
        self.assertEqual(self.allocate(truck, 0)["moved"], 1)
        # O.S. que não está mais aberta: volta para a mais recente.
        self.plan(0, params={"base": "SANTA CRUZ", "order_number": "999999"})
        orders = self.front(self.overview(), 0)["orders"]
        self.assertEqual((orders["order"], orders["missing_order"]), ("332553", "999999"))

    def test_audit_rules(self):
        groups = production.list_catalog(self.admin["id"], include_inactive=True)["groups"]
        fert_group = next(item for item in groups if "FERTIRRIG" in item["name"].upper())
        # Fert convencional (346/342) fica no grupo Fertirrigação, mas não entra no dimensionamento;
        # frente do grupo sem operação nenhuma entra.
        conventional = production.save_service_front(self.admin["id"], {
            "name": "FERT CONV 01", "group_id": fert_group["id"], "display_style": "front", "units": ["NRD"],
            "default_operations": "346, 342"})
        empty = production.save_service_front(self.admin["id"], {
            "name": "FT.70", "group_id": fert_group["id"], "display_style": "front", "units": ["NRD"]})
        production.save_items_sheet(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "rows": [
            {"service_front_id": conventional["id"], "sector": "3335", "status": self.status, "operation": "346"},
            {"service_front_id": empty["id"], "sector": "3803", "status": self.status, "operation": ""}]})
        names = {item["name"] for item in self.overview()["fronts"]}
        self.assertIn("FT.70", names)
        self.assertNotIn("FERT CONV 01", names)
        # O tipo do equipamento não muda depois do cadastro.
        truck = self.equipment("truck", "612")
        with self.assertRaisesRegex(ValueError, "tipo"):
            fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "tractor", "prefix": "612"},
                                     equipment_id=truck)
        # Excluir tira o CV da frente e a frente continua aceitando alocação.
        other = self.equipment("truck", "615")
        self.plan(0, params={"base": "SANTA CRUZ"}, trucks=[truck])
        fert.delete_fert_equipment(self.user["id"], "NRD", truck)
        self.assertEqual(self.front(self.overview(), 0)["trucks"], [])
        self.allocate(other, 0)
        self.assertEqual(self.front(self.overview(), 0)["trucks"], [other])

    def test_simultaneous_edit_of_the_same_front(self):
        # Dois analistas abrem a FT.54; o primeiro salva; o segundo não sobrescreve sem ver.
        version = self.front(self.overview(), 0)["plan_version"]
        truck = self.equipment("truck", "612")
        self.plan(0, params={"base": "SANTA CRUZ"}, trucks=[truck], version=version)
        with self.assertRaisesRegex(ValueError, "alterada por Analista"):
            self.plan(0, params={"base": "SANTA CRUZ"}, trucks=[], version=version)
        self.assertEqual(self.front(self.overview(), 0)["trucks"], [truck])
        # Com a versão atual (reaberto), grava.
        current = self.front(self.overview(), 0)["plan_version"]
        self.plan(0, params={"base": "SANTA CRUZ"}, trucks=[], version=current)
        # Uma troca de CV feita por outro (arrastar) também muda a versão da frente de origem.
        self.plan(0, params={"base": "SANTA CRUZ"}, trucks=[truck])
        before = self.front(self.overview(), 0)["plan_version"]
        self.allocate(truck)
        self.assertNotEqual(self.front(self.overview(), 0)["plan_version"], before)

    def test_busy_database_answers_try_again(self):
        # Banco ocupado além da espera: aviso para tentar de novo (503), não erro genérico.
        import io
        import sqlite3
        from backend.controllers import application_controller as app
        captured = {}

        def start_response(status, headers):
            captured["status"] = status

        environ = {"REQUEST_METHOD": "GET", "PATH_INFO": "/api/production/fert", "QUERY_STRING": "",
                   "wsgi.input": io.BytesIO(b""), "HTTP_HOST": "localhost", "wsgi.url_scheme": "http"}
        with patch.object(app, "_handle", side_effect=sqlite3.OperationalError("database is locked")):
            body = b"".join(app.application(environ, start_response)).decode("utf-8")
        self.assertTrue(captured["status"].startswith("503"))
        self.assertIn("tente de novo", body)
        with patch.object(app, "_handle", side_effect=sqlite3.OperationalError("no such table: x")):
            with self.assertRaises(sqlite3.OperationalError):
                app.application(environ, start_response)

    def stage(self, equipment_id, stage, **kwargs):
        return fert.save_fert_stage(self.user["id"], {"unit_code": "NRD", "work_date": DAY,
                                                      "equipment_id": equipment_id, "stage": stage, **kwargs})

    def test_cycle_checks_share_the_retry_and_learn_loading_and_unloading_times(self):
        tractors = [self.crew(0), self.equipment("tractor", "847")]
        truck = self.equipment("truck", "612")
        self.plan(0, tractors=tractors, trucks=[truck])
        front_id = self.fronts[0]["id"]
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_000):
            self.stage(truck, "loading")
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_300):
            self.stage(truck, "loaded", cycle_check={"phase": "loading", "front_id": front_id,
                                                      "since": 1_000_000, "retry_at": None, "postpone": False})
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_700):
            self.stage(truck, "waiting_unload", cycle_check={"phase": "loaded", "front_id": front_id,
                                                              "since": 1_000_300, "retry_at": None, "postpone": False})
        waiting = next(item for item in self.overview()["equipment"] if item["id"] == truck)
        self.assertEqual((waiting["cycle_stage"], waiting["cycle_tractors"]), ("waiting_unload", None))
        with patch("backend.models.production.fert.common.time.time", return_value=1_001_000):
            self.stage(truck, "unloading")
        check = {"phase": "unloading", "front_id": front_id, "since": 1_001_000, "retry_at": None, "postpone": True}
        original_revision = self.overview()["cycle_revision"]
        with patch("backend.models.production.fert.common.time.time", return_value=1_001_400):
            self.assertEqual(self.stage(truck, "empty", cycle_check=check)["retry_at"], 1_002_000)
        reader = fert.fert_overview(self.viewer["id"], "NRD", DAY)
        self.assertGreater(reader["cycle_revision"], original_revision)
        self.assertEqual(fert.fert_cycle_revision(self.viewer["id"], "NRD", DAY)["revision"], reader["cycle_revision"])
        self.assertEqual(next(item for item in reader["equipment"] if item["id"] == truck)["cycle_check_at"], 1_002_000)
        second = {"unit_code": "NRD", "work_date": DAY, "equipment_id": truck, "stage": "empty", "cycle_check": check}
        self.assertEqual(fert.save_fert_stage(self.admin["id"], second), {"ok": True, "changed": False, "retry_at": 1_002_000})
        with patch("backend.models.production.fert.common.time.time", return_value=1_001_600):
            self.assertTrue(fert.save_fert_stage(self.admin["id"], {**second, "cycle_check": {**check, "postpone": False}})["changed"])
        with self.assertRaisesRegex(ValueError, "etapa do CV 612 mudou"):
            self.stage(truck, "empty", cycle_check=check)
        overview = self.overview()
        cv = next(item for item in overview["equipment"] if item["id"] == truck)
        self.assertEqual((cv["cycle_stage"], cv["cycle_check_at"]), ("empty", None))
        self.assertEqual(self.front(overview, 0)["cycle_estimates"], {"loading": 300, "unloading": 600})
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "kind": "tractor", "status": self.STOPPED},
                                 equipment_id=tractors[0], partial=True)
        self.assertEqual(self.front(self.overview(), 0)["cycle_estimates"], {"loading": 300, "unloading": 1200})

    def test_shared_cycle_operation_reuses_the_phase_and_send_clock(self):
        params = {"unit_code": "NRD", "name": "Conferência da carga", "phase": "loaded", "color": "violet"}
        with self.assertRaises(PermissionError):
            fert.save_fert_cycle_operation(self.user["id"], params)
        custom = fert.save_fert_cycle_operation(self.admin["id"], {**params, "unit_code": "PPT"})
        self.assertEqual(custom["color"], "violet")
        with self.assertRaisesRegex(ValueError, "cor da paleta"):
            fert.save_fert_cycle_operation(self.admin["id"], {**params, "name": "Outra etapa", "color": "inválida"})
        with self.assertRaisesRegex(ValueError, "Já existe"):
            fert.save_fert_cycle_operation(self.admin["id"], {**params, "name": "conferencia da carga"})
        for unit in ("PPT", "NRD"):
            self.assertIn(custom, fert.fert_overview(self.admin["id"], unit, DAY)["cycle_stages"])

        truck = self.equipment("truck", "612")
        self.plan(0, tractors=[self.equipment("tractor", "846")])
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_000):
            self.allocate(truck, 0)
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_060):
            self.stage(truck, custom["key"])
        overview = self.overview()
        cv = next(item for item in overview["equipment"] if item["id"] == truck)
        self.assertEqual((cv["cycle_stage"], cv["cycle_stage_at"]), (custom["key"], 1_000_000))
        self.assertEqual(self.front(overview, 0)["last_sent_at"], 1_000_000)
        self.assertTrue(any(event["action"] == "stage" and custom["name"] in event["detail"] for event in overview["events"]))

    def test_cv_stage_and_send_control(self):
        # Alocar = o CV sai da base carregado para a frente: etapa "indo carregado" e conta como envio.
        tractors = [self.equipment("tractor", prefix) for prefix in ("846", "847", "1056")]
        trucks = [self.equipment("truck", prefix) for prefix in ("612", "615")]
        self.plan(0, params={"base": "SANTA CRUZ"}, tractors=tractors)
        ft54 = self.front(self.overview(), 0)
        self.assertEqual((ft54["last_sent_at"], ft54["next_send_at"]), (None, None))
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_000):
            self.allocate(trucks[0], 0)
        overview = self.overview()
        ft54 = self.front(overview, 0)
        cv = next(item for item in overview["equipment"] if item["id"] == trucks[0])
        self.assertEqual((cv["cycle_stage"], cv["cycle_stage_at"]), ("loaded", 1_000_000))
        # Próximo envio = último envio + "saída a cada" da frente.
        self.assertEqual(ft54["last_sent_at"], 1_000_000)
        self.assertEqual(ft54["next_send_at"], int(1_000_000 + ft54["calc"]["interval_min"] * 60))
        # A confirmação é da viagem exibida: uma saída anterior ou outra frente não pode mudar a etapa.
        arrival = {"front_id": ft54["service_front_id"], "departed_at": 1_000_000}
        for stale in ({**arrival, "departed_at": 999_999}, {**arrival, "front_id": self.fronts[1]["id"]}):
            with self.assertRaisesRegex(ValueError, "A viagem do CV 612 mudou"):
                self.stage(trucks[0], "unloading", arrival=stale)
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_600):
            self.assertTrue(self.stage(trucks[0], "unloading", arrival=arrival)["changed"])
        with self.assertRaisesRegex(ValueError, "A viagem do CV 612 mudou"):
            self.stage(trucks[0], "unloading", arrival=arrival)
        cv = next(item for item in self.overview()["equipment"] if item["id"] == trucks[0])
        self.assertEqual((cv["cycle_stage"], cv["cycle_stage_at"]), ("unloading", 1_000_600))
        for stage in ("empty", "loading"):
            self.assertTrue(self.stage(trucks[0], stage)["changed"])
        self.assertFalse(self.stage(trucks[0], "loading")["changed"])
        with patch("backend.models.production.fert.common.time.time", return_value=1_000_900):
            self.stage(trucks[0], "loaded")
        self.assertEqual(self.front(self.overview(), 0)["last_sent_at"], 1_000_900)
        details = [(item["action"], item["detail"]) for item in self.overview()["events"] if item["prefix"] == "612"]
        self.assertIn(("dispatch", "Saiu carregado para a FT.54"), details)
        self.assertIn(("stage", "Voltando vazio · FT.54"), details)
        # Sem frente não tem etapa; etapa inválida e CV fora de operação são recusados.
        with self.assertRaisesRegex(ValueError, "não está em nenhuma frente"):
            self.stage(trucks[1], "loaded")
        with self.assertRaisesRegex(ValueError, "Etapa inválida"):
            self.stage(trucks[0], "voando")
        with self.assertRaisesRegex(ValueError, "CV não encontrado"):
            self.stage(tractors[0], "loaded")
        # Saiu da frente: fica sem etapa.
        self.allocate(trucks[0])
        cv = next(item for item in self.overview()["equipment"] if item["id"] == trucks[0])
        self.assertEqual((cv["cycle_stage"], cv["cycle_stage_at"]), ("", 0))

    def test_cv_needs_a_working_tractor_in_the_front(self):
        # Sem trator na conta a frente não recebe CV (pelo plano, pela alocação ou pelo popup).
        truck = self.equipment("truck", "612")
        with self.assertRaisesRegex(ValueError, "FT.54 não tem trator em atividade"):
            fert.allocate_fert_equipment(self.user["id"], {"unit_code": "NRD", "work_date": DAY, "equipment_id": truck,
                                                           "service_front_id": self.fronts[0]["id"]})
        with self.assertRaisesRegex(ValueError, "não tem trator em atividade"):
            self.plan(0, tractors=[], trucks=[truck])
        # O único trator parado ativa o bloqueio automático; voltando a operar, a frente recebe o CV.
        tractor = self.equipment("tractor", "846")
        self.plan(0, tractors=[tractor])
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "tractor", "prefix": "846",
                                                   "status": self.STOPPED, "work_date": DAY}, equipment_id=tractor)
        with self.assertRaisesRegex(ValueError, "todos os equipamentos estão fora de operação"):
            self.plan(0, tractors=[tractor], trucks=[truck])
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "tractor", "prefix": "846",
                                                   "status": self.BUSY, "work_date": DAY}, equipment_id=tractor)
        self.plan(0, tractors=[tractor], trucks=[truck])
        self.assertEqual(self.front(self.overview(), 0)["trucks"], [truck])

    def test_fert_module_permission(self):
        # Sem o módulo Fertirrigação, quem tem a Produção Agrícola não entra; Consultar só vê;
        # Editar configura e aloca; a unidade continua a liberada na Produção.
        self.grant_fert(self.user["id"], view=False)
        with self.assertRaisesRegex(PermissionError, "acesso à Fertirrigação"):
            self.overview()
        with self.assertRaisesRegex(PermissionError, "acesso à Fertirrigação"):
            self.equipment("truck", "700")
        self.grant_fert(self.user["id"], edit=False)
        self.assertEqual(self.overview()["permissions"], {"edit": False, "configure_cycle": False})
        with self.assertRaisesRegex(PermissionError, "somente para consulta na Fertirrigação"):
            self.plan(0, params={"base": "SANTA CRUZ"})
        self.grant_fert(self.user["id"], edit=True)
        self.assertEqual(self.overview()["permissions"], {"edit": True, "configure_cycle": False})
        with self.assertRaisesRegex(PermissionError, "PPT não está liberada"):
            fert.fert_overview(self.user["id"], "PPT", DAY)
        self.assertEqual(fert.fert_overview(self.admin["id"], "NRD", DAY)["permissions"], {"edit": True, "configure_cycle": True})

    def test_stale_equipment_table_is_upgraded(self):
        # Banco de uma versão intermediária: frota sem situação/gás. Vazia, é recriada.
        from backend.models import storage
        with connection() as conn:
            conn.execute("DROP TABLE main.production_fert_equipment")
            conn.execute("""CREATE TABLE main.production_fert_equipment (id INTEGER PRIMARY KEY, unit_code TEXT, kind TEXT,
                prefix TEXT, capacity_m3 REAL, status TEXT, notes TEXT, created_by INTEGER, updated_by INTEGER,
                created_at INTEGER, updated_at INTEGER)""")
            storage._reset_stale_fert_tables(conn)
            storage._create_production_tables(conn)
            columns = {row[1] for row in conn.execute("PRAGMA main.table_info(production_fert_equipment)")}
        self.assertTrue({"status_changed_by", "fuel", "gas_level_pct", "gas_updated_at", "gas_tank_capacity", "gas_tank_unit"} <= columns)
        self.equipment("truck", "612", fuel="gas", gas_level_pct=50)

    def test_old_fixed_statuses_are_read_by_group(self):
        # Frota gravada na versão anterior (lista fixa com CHECK): a tabela é recriada sem a lista e os
        # valores antigos valem pelo grupo (available = Aguardando, workshop = Parado).
        from backend.models import storage
        with connection() as conn:
            conn.execute("DROP TABLE main.production_fert_equipment")
            conn.execute("""CREATE TABLE main.production_fert_equipment (id INTEGER PRIMARY KEY AUTOINCREMENT,
                unit_code TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, prefix TEXT NOT NULL COLLATE NOCASE, capacity_m3 REAL,
                status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('active', 'available', 'workshop', 'no_driver', 'support', 'inactive')),
                notes TEXT NOT NULL DEFAULT '', status_changed_by INTEGER, status_changed_at INTEGER,
                fuel TEXT NOT NULL DEFAULT 'diesel', gas_level_pct REAL, gas_updated_by INTEGER, gas_updated_at INTEGER,
                created_by INTEGER, updated_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                UNIQUE (unit_code, kind, prefix))""")
            conn.execute("""INSERT INTO main.production_fert_equipment (unit_code,kind,prefix,status,created_at,updated_at)
                            VALUES ('NRD','truck','612','available',1,1), ('NRD','tractor','846','workshop',1,1)""")
            storage._upgrade_fert_equipment_status(conn)
            sql = conn.execute("SELECT sql FROM main.sqlite_master WHERE name='production_fert_equipment'").fetchone()[0]
        self.assertNotIn("CHECK (status IN", sql)
        items = {item["prefix"]: item for item in self.overview()["equipment"]}
        self.assertEqual((items["612"]["status"], items["612"]["working"]), (self.FREE, True))
        self.assertEqual((items["846"]["status"], items["846"]["working"]), (self.STOPPED, False))
        self.assertTrue(items["846"]["in_maintenance"])
        fert.save_fert_equipment(self.user["id"], {"unit_code": "NRD", "kind": "tractor", "prefix": "846",
                                                   "status": self.BUSY, "work_date": DAY}, equipment_id=items["846"]["id"])

    def test_base_names(self):
        self.assertEqual({fert.base_key(name) for name in ("BASE STA CRUZ", "Santa Cruz", "SANTA CRUZ")}, {"SANTA CRUZ"})
        self.assertEqual(fert.base_key("BIÉ"), fert.base_key("BIE"))

if __name__ == "__main__":
    unittest.main()
