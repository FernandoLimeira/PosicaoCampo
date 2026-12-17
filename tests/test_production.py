import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.models import database as db
from backend.models import production
from backend.models import storage


class ProductionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        for name, value in {
            "DATA_DIR": root,
            "AUTH_DB_PATH": root / "usuarios.db",
            "OPERATIONS_DB_PATH": root / "dados.db",
            "LEGACY_DB_PATH": root / "legacy.db",
        }.items():
            patcher = patch.object(config, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

        db.init_db()
        self.admin = db.create_or_update_admin("Admin", "Admin-pass-42")
        self.user = db.create_user(
            "Analista",
            "Analyst-pass-42",
            role="analyst",
            base_unit="NRD",
            production_access={
                "enabled": True,
                "permissions": {"fill": True},
                "units": ["NRD", "PPT"],
            },
        )
        self.viewer = db.create_user(
            "Consulta",
            "Viewer-pass-42",
            role="analyst",
            base_unit="NRD",
            production_access={
                "enabled": True,
                "permissions": {"fill": False},
                "units": ["NRD"],
            },
        )
        db.initialize_units(
            [
                {"code": code, "name": definition["name"], "rows": [], "metrics": [], "rain": []}
                for code, definition in db.UNIT_DEFINITIONS.items()
            ],
            self.admin["id"],
        )
        db.save_sector_base_item("3392", "10", "SANTA TEREZINHA", self.admin["id"])

    def _group(self, name="Fertirrigação"):
        catalog = production.list_catalog(self.admin["id"], include_inactive=True)
        return next(group for group in catalog["groups"] if group["name"] == name)

    def _front(self, *, name="FRENTE 01 EX", units=None, display_style="front"):
        group = self._group()
        return production.save_service_front(
            self.admin["id"],
            {
                "name": name,
                "group_id": group["id"],
                "display_style": display_style,
                "position": 1,
                "units": units or ["NRD"],
                "is_active": True,
            },
        )

    def test_responsibility_uses_the_sixth_day_and_unit_specific_replacements(self):
        front = self._front(units=["NRD", "PPT"])
        rule = {
            "unit_code": "NRD", "service_front_id": front["id"], "shift": "B",
            "kind": "cycle", "work_date": "2026-11-20", "responsible_name": "João", "relief_name": "Maria",
        }
        with self.assertRaises(PermissionError):
            production.save_responsibility_rule(self.user["id"], rule)
        with self.assertRaises(ValueError):
            production.save_responsibility_rule(self.admin["id"], {**rule, "unit_code": "RBR"})
        rule_id = production.save_responsibility_rule(self.admin["id"], rule)
        self.assertEqual(production.get_responsibility_catalog(self.viewer["id"], "NRD")["rules"][0]["id"], rule_id)
        with self.assertRaises(PermissionError):
            production.get_responsibility_catalog(self.viewer["id"], "PPT")["rules"]
        for unit in ("NRD", "PPT"):
            production.save_my_item(self.user["id"], {
                "unit_code": unit, "service_front_id": front["id"], "work_date": "2026-11-20",
                "sector": "3392", "section": "10", "farm": "SANTA TEREZINHA", "status": "EM ATIVIDADE",
            })

        def responsibles(unit, day):
            data = production.list_my_items(self.user["id"], unit, f"2026-11-{day}", with_orders=False)
            return data["items"][0]["responsibles"]

        self.assertEqual(responsibles("NRD", 19), {})
        for day in (20, 21, 22, 23, 24, 26):
            self.assertEqual(responsibles("NRD", day), {"B": "João"})
        self.assertEqual(responsibles("NRD", 25), {"B": "Maria"})
        self.assertEqual(responsibles("PPT", 25), {})
        replacement = production.save_responsibility_rule(self.admin["id"], {
            **rule, "kind": "replacement", "work_date": "2026-11-25", "responsible_name": "Ana",
        })
        self.assertEqual(responsibles("NRD", 25), {"B": "Ana"})
        self.assertEqual(responsibles("NRD", 26), {"B": "João"})
        production.delete_responsibility_rule(self.admin["id"], "NRD", replacement)
        self.assertEqual(responsibles("NRD", 25), {"B": "Maria"})
        production.save_responsibility_rule(self.admin["id"], {**rule, "relief_name": ""}, rule_id=rule_id)
        self.assertEqual(responsibles("NRD", 25), {"B": ""})

    def test_responsibility_whatsapp_is_normalized_and_shown_for_who_is_on_shift(self):
        front = self._front()
        rule = {"unit_code": "NRD", "service_front_id": front["id"], "shift": "B", "kind": "cycle",
                "work_date": "2026-11-20", "responsible_name": "João", "relief_name": "Maria",
                "responsible_whatsapp": "(18) 99123-4567", "relief_whatsapp": "+55 18 3333-4444"}
        self.assertEqual(production.normalize_whatsapp("18991234567", "x"), "5518991234567")
        # Jeitos comuns de escrever o número (Polo MS: DDD 67), todos para o mesmo WhatsApp.
        for typed in ("(67) 99123-4567", "067 99123-4567", "0 15 67 99123-4567", "015 67 99123-4567",
                      "+55 67 99123-4567", "0055 67 99123-4567", "5567991234567", "99123-4567"):
            with self.subTest(typed=typed):
                self.assertEqual(production.normalize_whatsapp(typed, "x", "RBR"), "5567991234567")
        self.assertEqual(production.normalize_whatsapp("(67) 9912-3456", "x"), "5567999123456")  # celular sem o 9
        self.assertEqual(production.normalize_whatsapp("67 3411-2233", "x"), "556734112233")    # fixo
        with self.assertRaisesRegex(ValueError, "99123-4567"):  # sem DDD e sem unidade: não adivinha
            production.normalize_whatsapp("99123-4567", "x")
        # Sem DDD, a escala usa o DDD da unidade (NRD: 18).
        self.assertEqual(production.normalize_whatsapp("99123-4567", "x", "NRD"), "5518991234567")
        for invalid in ("1234", "(00) 99123-4567", "+1 555 123 4567"):
            with self.assertRaisesRegex(ValueError, "WhatsApp"):
                production.save_responsibility_rule(self.admin["id"], {**rule, "responsible_whatsapp": invalid})
        rule_id = production.save_responsibility_rule(self.admin["id"], rule)
        saved = production.get_responsibility_catalog(self.admin["id"], "NRD")["rules"][0]
        self.assertEqual((saved["responsible_whatsapp"], saved["relief_whatsapp"]), ("5518991234567", "551833334444"))
        production.save_my_item(self.user["id"], {"unit_code": "NRD", "service_front_id": front["id"],
            "work_date": "2026-11-20", "sector": "3392", "status": "EM ATIVIDADE"})

        def on_shift(day):
            item = production.list_my_items(self.user["id"], "NRD", f"2026-11-{day}", with_orders=False)["items"][0]
            return [(person["name"], person["whatsapp"]) for person in item["responsibility_team"]["B"]]

        self.assertEqual(on_shift(24), [("João", "5518991234567")])
        self.assertEqual(on_shift(25), [("Maria", "551833334444")])  # folga do ciclo: o folguista
        # Substituição sem número: usa o WhatsApp da mesma pessoa em outra escala da unidade.
        production.save_responsibility_rule(self.admin["id"], {
            **rule, "kind": "replacement", "work_date": "2026-11-26", "responsible_name": "maria",
            "responsible_whatsapp": "", "relief_whatsapp": ""})
        self.assertEqual(on_shift(26), [("maria", "551833334444")])
        # Sem folguista, o WhatsApp dele não é gravado.
        production.save_responsibility_rule(self.admin["id"], {**rule, "kind": "fixed", "relief_name": ""}, rule_id=rule_id)
        saved = production.get_responsibility_catalog(self.admin["id"], "NRD")["rules"]
        self.assertEqual(next(item for item in saved if item["id"] == rule_id)["relief_whatsapp"], "")

    def test_responsibility_can_be_scheduled_for_several_fronts_in_one_unit(self):
        admin = self.admin["id"]
        first, second, third = [self._front(name=name) for name in ("FRENTE A", "FRENTE B", "FRENTE C")]
        other_unit = self._front(name="FRENTE PPT", units=["PPT"])
        front_ids = [first["id"], second["id"]]
        payload = {"unit_code": "NRD", "service_front_ids": front_ids, "shift": "B", "kind": "cycle",
                   "work_date": "2026-11-20", "responsible_name": "João", "relief_name": "Maria"}
        with self.assertRaises(PermissionError):
            production.save_responsibility_rules(self.user["id"], payload)
        with self.assertRaises(ValueError):
            production.save_responsibility_rules(admin, {**payload, "service_front_ids": [first["id"], other_unit["id"]]})
        self.assertEqual(production.get_responsibility_catalog(admin, "NRD")["rules"], [])

        ids = production.save_responsibility_rules(admin, payload)
        self.assertEqual(len(ids), 2)
        with self.assertRaisesRegex(ValueError, "Já existe uma escala"):
            production.save_responsibility_rules(admin, {**payload, "service_front_ids": [third["id"], first["id"]]})
        rules = production.get_responsibility_catalog(admin, "NRD")["rules"]
        self.assertEqual({rule["service_front_id"] for rule in rules}, set(front_ids))
        self.assertTrue(all(rule["responsible_name"] == "João" and rule["relief_name"] == "Maria" for rule in rules))
        for front_id in front_ids:
            production.save_my_item(self.user["id"], {"unit_code": "NRD", "service_front_id": front_id,
                "work_date": "2026-11-20", "sector": "3392", "status": "EM ATIVIDADE"})
        for date, expected_name in (("2026-11-24", "João"), ("2026-11-25", "Maria")):
            items = production.list_my_items(self.user["id"], "NRD", date, with_orders=False)["items"]
            self.assertEqual([item["responsibles"] for item in items], [{"B": expected_name}] * 2)

    def test_editing_grouped_responsibilities_is_atomic_and_checks_current_assignments(self):
        admin = self.admin["id"]
        first, second = [self._front(name=name, units=["NRD", "PPT"]) for name in ("FRENTE A", "FRENTE B")]
        front_ids = [first["id"], second["id"]]
        previous = {"kind": "cycle", "role_id": 1, "shift": "C", "work_date": "2026-11-25",
                    "responsible_name": "Renato", "relief_name": ""}
        ids = production.save_responsibility_rules(admin, {**previous, "unit_code": "NRD", "service_front_ids": front_ids})
        targets = [{"id": rule_id, "service_front_id": front_id} for rule_id, front_id in zip(ids, front_ids)]
        change = {**previous, "unit_code": "NRD", "targets": targets, "previous": previous,
                  "work_date": "2026-11-24", "relief_name": "Maria"}
        other = production.save_responsibility_rule(admin, {**previous, "unit_code": "PPT", "service_front_id": first["id"]})
        production.save_responsibility_rule(admin, {**previous, "unit_code": "NRD", "service_front_id": second["id"],
                                                     "work_date": "2026-11-24"})
        with self.assertRaises(PermissionError):
            production.update_responsibility_rules(self.user["id"], change)
        with self.assertRaisesRegex(ValueError, "Já existe uma escala.*FRENTE B"):
            production.update_responsibility_rules(admin, change)
        rules = {rule["id"]: rule for rule in production.get_responsibility_catalog(admin, "NRD")["rules"]}
        self.assertTrue(all(rules[rule_id]["work_date"] == "2026-11-25" for rule_id in ids))
        with self.assertRaisesRegex(ValueError, "Uma das escalas foi alterada"):
            production.update_responsibility_rules(admin, {**change, "unit_code": "PPT"})

        saved = production.update_responsibility_rules(admin, {**change, "work_date": "2026-11-26"})
        self.assertEqual(saved, ids)
        rules = {rule["id"]: rule for rule in production.get_responsibility_catalog(admin, "NRD")["rules"]}
        self.assertEqual([(rules[rule_id]["service_front_id"], rules[rule_id]["work_date"], rules[rule_id]["relief_name"])
                          for rule_id in ids], [(front_id, "2026-11-26", "Maria") for front_id in front_ids])
        ppt, = production.get_responsibility_catalog(admin, "PPT")["rules"]
        self.assertEqual((ppt["id"], ppt["work_date"], ppt["relief_name"]), (other, "2026-11-25", ""))
        with self.assertRaisesRegex(ValueError, "Uma das escalas foi alterada"):
            production.update_responsibility_rules(admin, change)

    def test_existing_database_adds_responsibility_table_without_losing_entries(self):
        front = self._front()
        day = "2026-11-22"
        saved = production.save_my_item(self.user["id"], {
            "unit_code": "NRD", "service_front_id": front["id"], "work_date": day,
            "sector": "3392", "status": "EM ATIVIDADE",
        })
        with storage.connection() as conn:
            conn.execute("DROP TABLE production_front_responsibilities")
            conn.execute("UPDATE schema_info SET value='5' WHERE key='production_schema_version'")
        db.init_db()

        def current_item():
            return production.list_my_items(self.viewer["id"], "NRD", day, scope="all")["items"][0]

        item = current_item()
        self.assertEqual((item["id"], item["entry"], item["responsibles"]), (saved["id"], saved["entry"], {}))
        production.save_responsibility_rule(self.admin["id"], {
            "unit_code": "NRD", "service_front_id": front["id"], "shift": "B", "work_date": day,
            "kind": "cycle", "responsible_name": "Titular", "relief_name": "Folguista",
        })
        db.init_db()
        self.assertEqual(current_item()["responsibles"], {"B": "Titular"})

    def test_responsibility_roles_upgrade_preserves_legacy_schedules_and_ids(self):
        front = self._front()
        with storage.connection() as conn:
            conn.execute("DROP TABLE production_front_responsibilities")
            conn.execute("DROP TABLE production_responsibility_roles")
            conn.execute("""CREATE TABLE production_front_responsibilities (
                id INTEGER PRIMARY KEY AUTOINCREMENT, unit_code TEXT NOT NULL COLLATE NOCASE,
                service_front_id INTEGER NOT NULL, shift TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('cycle','replacement')),
                work_date TEXT NOT NULL, responsible_name TEXT NOT NULL, relief_name TEXT NOT NULL,
                updated_by INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                UNIQUE(unit_code,service_front_id,shift,kind,work_date),
                FOREIGN KEY(service_front_id) REFERENCES production_service_fronts(id) ON DELETE CASCADE
            )""")
            conn.execute("""INSERT INTO production_front_responsibilities VALUES
                          (31,'NRD',?,'B','cycle','2026-11-20','Titular','Folguista',?,1795000000)""", (front["id"], self.admin["id"]))
            conn.execute("UPDATE sqlite_sequence SET seq=42 WHERE name='production_front_responsibilities'")
            conn.execute("UPDATE schema_info SET value='6' WHERE key='production_schema_version'")
        for _ in range(2):
            db.init_db()
            rule, = production.get_responsibility_catalog(self.viewer["id"], "NRD")["rules"]
            self.assertEqual((rule["id"], rule["role_name"], rule["responsible_name"], rule["relief_name"]),
                             (31, "Encarregado", "Titular", "Folguista"))
        focal = production.save_responsibility_rule(self.admin["id"], {
            "unit_code": "NRD", "service_front_id": front["id"], "role_id": 2, "shift": "B",
            "kind": "fixed", "work_date": "2026-11-20", "responsible_name": "Maria",
        })
        self.assertGreater(focal, 42)

    def test_responsibility_roles_and_day_off_are_independent_and_permissions_match(self):
        front = self._front(units=["NRD", "PPT"])
        admin = self.admin["id"]
        viewer = self.viewer["id"]
        catalog = production.get_responsibility_catalog(admin, "NRD")
        self.assertEqual(catalog["permissions"], {"edit_roles": True, "edit_schedules": True})
        self.assertEqual([(role["name"], role["role_type"]) for role in catalog["roles"]],
                         [("Encarregado", "lead"), ("Ponto focal", "support")])
        self.assertEqual(production.get_responsibility_catalog(viewer, "NRD")["permissions"],
                         {"edit_roles": False, "edit_schedules": False})
        with self.assertRaises(PermissionError):
            production.save_responsibility_role(self.user["id"], {"name": "Apoio local", "role_type": "support"})
        support_id = production.save_responsibility_role(admin, {"name": "Apoio local", "role_type": "support"})
        base = {"unit_code": "NRD", "service_front_id": front["id"], "shift": "B", "work_date": "2026-11-20"}
        production.save_my_item(self.user["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE"})
        production.save_responsibility_rule(admin, {**base, "kind": "cycle", "responsible_name": "Ana", "relief_name": "Bia"})
        production.save_responsibility_rule(admin, {**base, "kind": "fixed", "role_id": support_id, "responsible_name": "Maria"})
        leave = {**base, "work_date": "2026-11-23", "kind": "day_off", "role_id": support_id, "responsible_name": "José"}
        production.save_responsibility_rule(admin, leave)
        with self.assertRaisesRegex(ValueError, "Já existe"):
            production.save_responsibility_rule(admin, {**leave, "kind": "replacement"})
        production.save_responsibility_rule(admin, {**leave, "role_id": 1, "work_date": "2026-11-24", "responsible_name": ""})
        production.save_responsibility_role(admin, {"name": "Focal de campo", "role_type": "support"}, role_id=support_id)

        def team(day):
            item, = production.list_my_items(viewer, "NRD", day, scope="all")["items"]
            return item["responsibles"], [(person["role_name"], person["name"], person["day_off"])
                                          for person in item["responsibility_team"]["B"]]

        self.assertEqual(team("2026-11-23"), ({"B": "Ana"}, [("Encarregado", "Ana", False), ("Focal de campo", "José", True)]))
        self.assertEqual(team("2026-11-24"), ({"B": ""}, [("Encarregado", "", True), ("Focal de campo", "Maria", False)]))
        self.assertEqual(team("2026-11-25"), ({"B": "Bia"}, [("Encarregado", "Bia", True), ("Focal de campo", "Maria", False)]))
        self.assertEqual(production.get_responsibility_catalog(admin, "PPT")["rules"], [])

    def test_daily_summary_is_scoped_to_unit_date_and_shared_with_analysts(self):
        empty = production.get_daily_summary(self.user["id"], "NRD", "2026-10-16")
        self.assertIsNone(empty["rain_turn_mm"])
        self.assertEqual(empty["changes"], "")

        saved = production.save_daily_summary(self.user["id"], {
            "unit_code": "NRD", "work_date": "2026-10-16",
            "rain_turn_mm": "3,5", "rain_accumulated_mm": 10,
            "changes": "Frente 54 em teste.\nSem mudanças nas demais frentes.",
        })
        self.assertEqual(saved["rain_turn_mm"], 3.5)
        self.assertEqual(saved["rain_accumulated_mm"], 10)
        self.assertIn("Frente 54", production.get_daily_summary(self.viewer["id"], "NRD", "2026-10-16")["changes"])
        self.assertIsNone(production.get_daily_summary(self.user["id"], "PPT", "2026-10-16")["rain_turn_mm"])
        self.assertIsNone(production.get_daily_summary(self.user["id"], "NRD", "2026-10-15")["rain_turn_mm"])

        viewer_saved = production.save_daily_summary(self.viewer["id"], {
            "unit_code": "NRD", "work_date": "2026-10-16",
            "rain_turn_mm": 4, "rain_accumulated_mm": 10,
            "changes": "Turno atualizado pelo analista da unidade.",
        })
        self.assertEqual(viewer_saved["rain_turn_mm"], 4)
        rain_only = production.save_daily_summary(self.viewer["id"], {
            "unit_code": "NRD", "work_date": "2026-10-16",
            "rain_turn_mm": 5, "rain_accumulated_mm": 11,
        })
        self.assertEqual(rain_only["changes"], viewer_saved["changes"])
        with self.assertRaises(PermissionError):
            production.get_daily_summary(self.user["id"], "RBR", "2026-10-16")
        with self.assertRaises(PermissionError):
            production.save_daily_summary(self.user["id"], {
                "unit_code": "RBR", "work_date": "2026-10-16"
            })
        with self.assertRaisesRegex(ValueError, "Chuva do turno"):
            production.save_daily_summary(self.user["id"], {
                "unit_code": "NRD", "work_date": "2026-10-16", "rain_turn_mm": "-1"
            })

        db.init_db()
        self.assertEqual(production.get_daily_summary(self.user["id"], "NRD", "2026-10-16")["rain_turn_mm"], 5)

    def test_daily_summary_and_global_catalog_permissions_are_independent(self):
        from backend.models.production import get_user_access, save_user_access
        # A conta de consulta pode preencher o resumo sem editar frentes (regra antiga).
        self.assertTrue(get_user_access(self.viewer["id"])["permissions"]["summary"])
        self.assertFalse(get_user_access(self.viewer["id"])["permissions"]["fill"])
        save_user_access(self.viewer["id"], {
            "enabled": True, "permissions": {"fill": False, "summary": False}, "units": ["NRD"],
        }, actor_id=self.admin["id"])
        with self.assertRaisesRegex(PermissionError, "resumo diário"):
            production.save_daily_summary(self.viewer["id"], {
                "unit_code": "NRD", "work_date": "2026-10-16", "changes": "Não autorizado"
            })
        self.assertEqual(production.get_daily_summary(self.viewer["id"], "NRD", "2026-10-16")["changes"], "")
        save_user_access(self.viewer["id"], {
            "enabled": True,
            "permissions": {"fill": False, "summary": False, "configure": True},
            "units": ["PPT", "NRD", "RBR", "PST"],
        }, actor_id=self.admin["id"])
        self.assertTrue(production.list_catalog(self.viewer["id"], unit_code="NRD")["can_configure"])
        production.save_group(self.viewer["id"], {"name": "Grupo autorizado", "position": 100})
        with self.assertRaisesRegex(ValueError, "quatro unidades"):
            save_user_access(self.viewer["id"], {
                "enabled": True, "permissions": {"configure": True}, "units": ["NRD"],
            }, actor_id=self.admin["id"])

    def test_different_actions_per_unit_and_legacy_access_are_preserved(self):
        from backend.models.production import get_user_access, save_user_access
        # Contas anteriores à migração têm o comportamento herdado por unidade.
        with storage.auth_connection() as conn:
            conn.execute("UPDATE user_module_units SET can_fill=NULL,can_summary=NULL WHERE user_id=?", (self.user["id"],))
        db.init_db()  # migração repetida não deve sobrescrever acessos.
        self.assertTrue(get_user_access(self.user["id"])["unit_permissions"]["PPT"]["fill"])
        self.assertTrue(get_user_access(self.user["id"])["unit_permissions"]["NRD"]["fill"])

        access = save_user_access(self.user["id"], {
            "enabled": True, "permissions": {"configure": False},
            "unit_permissions": {
                "PPT": {"view": True, "fill": True, "summary": False},
                "NRD": {"view": True, "fill": False, "summary": True},
                "RBR": {"view": True, "fill": False, "summary": False},
            }
        }, actor_id=self.admin["id"])
        self.assertEqual(access["units"], ["PPT", "NRD", "RBR"])
        self.assertTrue(access["unit_permissions"]["PPT"]["fill"])
        self.assertFalse(access["unit_permissions"]["NRD"]["fill"])
        self.assertTrue(access["unit_permissions"]["NRD"]["summary"])
        self.assertFalse(access["unit_permissions"]["PPT"]["summary"])
        self.assertEqual(production.list_my_items(self.user["id"], "NRD", "2026-10-16")["permissions"]["fill"], False)
        with storage.connection() as conn:
            with self.assertRaisesRegex(PermissionError, "somente para consulta"):
                production._require_access(conn, self.user["id"], permission="fill", unit="NRD")
            with self.assertRaisesRegex(PermissionError, "resumo diário"):
                production._require_access(conn, self.user["id"], permission="summary", unit="PPT")
            with self.assertRaisesRegex(PermissionError, "resumo diário"):
                production._require_access(conn, self.user["id"], permission="summary", unit="RBR")
            production._require_access(conn, self.user["id"], permission="fill", unit="PPT")
            production._require_access(conn, self.user["id"], permission="summary", unit="NRD")
        # Reabrir base não pode reativar operação negada.
        db.init_db()
        self.assertFalse(get_user_access(self.user["id"])["unit_permissions"]["NRD"]["fill"])
        for bad in (
            {"view": False, "fill": True, "summary": False},
            {"view": True, "fill": 1, "summary": False},
        ):
            with self.assertRaises(ValueError):
                save_user_access(self.user["id"], {
                    "enabled": True, "unit_permissions": {"PPT": bad}
                }, actor_id=self.admin["id"])

    def test_access_is_unit_scoped_and_catalog_configuration_is_admin_only(self):
        access = production.get_user_access(self.user["id"])
        self.assertTrue(access["enabled"])
        self.assertTrue(access["permissions"]["fill"])
        self.assertEqual(access["units"], ["PPT", "NRD"])

        group = production.save_group(
            self.admin["id"],
            {"name": "Operação Especial", "position": 50, "is_active": True},
        )
        front = production.save_service_front(
            self.admin["id"],
            {
                "name": "FRENTE TESTE",
                "group_id": group["id"],
                "display_style": "front",
                "position": 2,
                "units": ["NRD"],
                "is_active": True,
            },
        )
        nrd = production.list_catalog(self.user["id"], unit_code="NRD")
        visible = [item for item_group in nrd["groups"] for item in item_group["fronts"]]
        self.assertEqual([item["id"] for item in visible], [front["id"]])
        self.assertFalse(nrd["can_configure"])

        ppt = production.list_catalog(self.user["id"], unit_code="PPT")
        self.assertFalse(any(item["id"] == front["id"] for item_group in ppt["groups"] for item in item_group["fronts"]))
        with self.assertRaises(PermissionError):
            production.list_catalog(self.user["id"], unit_code="RBR")
        with self.assertRaises(PermissionError):
            production.save_group(self.user["id"], {"name": "Não pode", "position": 1, "is_active": True})

    def test_admin_can_delete_unused_group_and_front_but_used_catalog_is_protected(self):
        group = production.save_group(
            self.admin["id"],
            {"name": "Grupo temporário", "position": 90, "is_active": True},
        )
        front = production.save_service_front(
            self.admin["id"],
            {
                "name": "FRENTE TEMPORÁRIA",
                "group_id": group["id"],
                "display_style": "front",
                "position": 1,
                "units": ["NRD"],
                "is_active": True,
            },
        )
        with self.assertRaisesRegex(ValueError, "frentes/serviços vinculados"):
            production.delete_group(self.admin["id"], group["id"])

        production.delete_service_front(self.admin["id"], front["id"])
        production.delete_group(self.admin["id"], group["id"])
        catalog = production.list_catalog(self.admin["id"], include_inactive=True)
        self.assertFalse(any(item["id"] == group["id"] for item in catalog["groups"]))

        used_front = self._front(name="FRENTE COM HISTÓRICO")
        production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD",
                "service_front_id": used_front["id"],
                "work_date": "2026-10-10",
                "sector": "3392",
                "section": "10",
                "farm": "SANTA TEREZINHA",
                "status": "EM ATIVIDADE",
                "observation": "Registro que deve permanecer",
            },
        )
        with self.assertRaisesRegex(ValueError, "já foi usada em lançamentos"):
            production.delete_service_front(self.admin["id"], used_front["id"])

        with self.assertRaises(PermissionError):
            production.delete_service_front(self.user["id"], used_front["id"])

    def test_personal_front_persists_next_day_and_daily_history_is_not_overwritten(self):
        front = self._front()
        day_one = production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD",
                "service_front_id": front["id"],
                "work_date": "2026-10-10",
                "sector": "3392",
                "section": "10",
                "farm": "SANTA TEREZINHA",
                "status": "EM ATIVIDADE",
                "observation": "Primeiro turno",
            },
        )
        item_id = day_one["id"]
        self.assertTrue(day_one["is_current_day"])
        self.assertEqual(day_one["entry"]["status"], "EM ATIVIDADE")

        next_day = production.list_my_items(self.user["id"], "NRD", "2026-10-11")
        self.assertEqual(len(next_day["items"]), 1)
        carried = next_day["items"][0]
        self.assertEqual(carried["id"], item_id)
        self.assertFalse(carried["is_current_day"])
        self.assertEqual(carried["entry"]["work_date"], "2026-10-10")

        updated = production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD",
                "service_front_id": front["id"],
                "work_date": "2026-10-11",
                "sector": "3400",
                "section": "",
                "farm": "OUTRA FAZENDA",
                "status": "SOLO ÚMIDO / TESTE",
                "observation": "Atualização do dia seguinte",
            },
            item_id=item_id,
        )
        self.assertTrue(updated["is_current_day"])
        self.assertEqual(updated["entry"]["sector"], "3400")

        with storage.connection() as conn:
            history = conn.execute(
                "SELECT work_date,sector,status,observation FROM production_daily_entries "
                "WHERE user_item_id=? ORDER BY work_date",
                (item_id,),
            ).fetchall()
        self.assertEqual(
            [tuple(row) for row in history],
            [
                ("2026-10-10", "3392", "EM ATIVIDADE", "Primeiro turno"),
                ("2026-10-11", "3400", "SOLO ÚMIDO / TESTE", "Atualização do dia seguinte"),
            ],
        )

        production.remove_my_item(self.user["id"], item_id)
        self.assertEqual(production.list_my_items(self.user["id"], "NRD", "2026-10-12")["items"], [])
        with storage.connection() as conn:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM production_daily_entries WHERE user_item_id=?", (item_id,)).fetchone()[0],
                2,
            )

    def test_unit_view_consolidates_items_from_multiple_analysts_without_changing_ownership(self):
        db.save_sector_base_item("3392", "20", "SANTA TEREZINHA II", self.admin["id"])
        other = db.create_user(
            "Analista 2",
            "Analyst-two-42",
            role="analyst",
            base_unit="NRD",
            production_access={
                "enabled": True,
                "permissions": {"fill": True},
                "units": ["NRD"],
            },
        )
        front_one = self._front(name="FRENTE ANALISTA 1")
        front_two = self._front(name="FRENTE ANALISTA 2")

        production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD", "service_front_id": front_one["id"],
                "work_date": "2026-10-13", "sector": "3392", "section": "10",
                "farm": "SANTA TEREZINHA", "status": "EM ATIVIDADE",
                "observation": "A mesma observação", "changes": "Mudança do analista 1",
            },
        )
        production.save_my_item(
            other["id"],
            {
                "unit_code": "NRD", "service_front_id": front_two["id"],
                "work_date": "2026-10-13", "sector": "3392", "section": "20",
                "farm": "SANTA TEREZINHA II", "status": "EM ATIVIDADE",
                "observation": "A mesma observação", "changes": "Mudança do analista 2",
            },
        )

        mine = production.list_my_items(self.user["id"], "NRD", "2026-10-13")
        self.assertEqual(mine["scope"], "mine")
        self.assertEqual(len(mine["items"]), 1)
        self.assertTrue(mine["items"][0]["is_own"])

        consolidated = production.list_my_items(self.user["id"], "NRD", "2026-10-13", scope="all")
        self.assertEqual(consolidated["scope"], "all")
        self.assertEqual(len(consolidated["items"]), 2)
        self.assertEqual({item["owner_name"] for item in consolidated["items"]}, {"Analista", "Analista 2"})
        self.assertEqual(sum(bool(item["is_own"]) for item in consolidated["items"]), 1)
        self.assertEqual({item["entry"]["changes"] for item in consolidated["items"]}, {
            "Mudança do analista 1", "Mudança do analista 2",
        })
        self.assertEqual([item["entry"]["observation"] for item in consolidated["items"]],
                         ["A mesma observação", "A mesma observação"])

        with self.assertRaisesRegex(ValueError, "Visualização"):
            production.list_my_items(self.user["id"], "NRD", "2026-10-13", scope="other")

    def test_multiple_sectors_are_saved_together_with_individual_statuses_and_retries(self):
        front = self._front(units=["NRD", "PPT"])
        payload = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19",
                   "sectors": [{"sector": "3392", "section": "10", "farm": "FAZENDA A", "status": "EM ATIVIDADE"},
                               {"sector": "3400", "section": "20", "farm": "FAZENDA B", "status": "SOLO ÚMIDO / TESTE"}]}
        items = production.save_my_items(self.user["id"], payload)
        self.assertEqual([item["entry"]["sector"] for item in items], ["3392", "3400"])
        self.assertEqual([item["entry"]["status"] for item in items], ["EM ATIVIDADE", "SOLO ÚMIDO / TESTE"])
        self.assertTrue(items[0]["sector_group_id"])
        self.assertEqual(items[0]["sector_group_id"], items[1]["sector_group_id"])
        retried = production.save_my_items(self.user["id"], payload)
        self.assertEqual([item["id"] for item in retried], [item["id"] for item in items])
        ppt = production.save_my_items(self.user["id"], {**payload, "unit_code": "PPT"})
        self.assertTrue(set(item["id"] for item in ppt).isdisjoint(item["id"] for item in items))
        self.assertEqual(len(production.list_my_items(self.user["id"], "NRD", "2026-10-19", scope="all")["items"]), 2)

    def test_multiple_sectors_roll_back_existing_update_and_new_insert_on_invalid_status(self):
        front = self._front()
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
        original = production.save_my_item(self.user["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE"})
        with self.assertRaises(ValueError):
            production.save_my_items(self.user["id"], {**base, "sectors": [
                {"sector": "3392", "status": "SOLO ÚMIDO / TESTE"},
                {"sector": "3400", "status": "EM ATIVIDADE"},
                {"sector": "3500", "status": "STATUS INVÁLIDO"}]})
        items = production.list_my_items(self.user["id"], "NRD", "2026-10-19")["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], original["id"])
        self.assertEqual(items[0]["entry"]["status"], "EM ATIVIDADE")

    def test_editing_a_front_adds_a_sector_with_its_own_operations(self):
        front = self._front()
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
        original = production.save_my_item(self.admin["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE",
                                                               "operation": "101", "observation": "Observação existente"})
        items = production.save_my_items(self.user["id"], {**base, "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"},
            {"sector": "3400", "status": "SOLO ÚMIDO / TESTE", "default_operation": "205"},
        ]}, item_id=original["id"])
        self.assertEqual(items[0]["id"], original["id"])
        self.assertEqual(items[0]["entry"]["observation"], "Observação existente")
        self.assertEqual([item["entry"]["operation"] for item in items], ["101", "205"])
        self.assertEqual(items[1]["entry"]["status"], "SOLO ÚMIDO / TESTE")
        with self.assertRaisesRegex(ValueError, "já está cadastrado"):
            production.save_my_items(self.user["id"], {**base, "sectors": [
                {"sector": "3392", "status": "SOLO ÚMIDO / TESTE"},
                {"sector": "3400", "status": "EM ATIVIDADE"},
            ]}, item_id=original["id"])
        saved = production.list_my_items(self.user["id"], "NRD", base["work_date"], scope="all")["items"]
        self.assertEqual({item["entry"]["sector"]: item["entry"]["status"] for item in saved},
                         {"3392": "EM ATIVIDADE", "3400": "SOLO ÚMIDO / TESTE"})

        updated = production.save_my_items(self.user["id"], {**base, "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"},
            {"id": items[1]["id"], "sector": "3400", "status": "EM ATIVIDADE"},
        ]}, item_id=original["id"])
        self.assertEqual([item["id"] for item in updated], [item["id"] for item in items])
        self.assertEqual(updated[0]["sector_group_id"], updated[1]["sector_group_id"])
        production.save_my_items(self.user["id"], {**base, "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"},
        ]}, item_id=original["id"])
        separate = production.list_my_items(self.user["id"], "NRD", base["work_date"], scope="all")["items"]
        self.assertEqual({item["id"]: item["sector_group_id"] for item in separate},
                         {items[0]["id"]: None, items[1]["id"]: None})
        self.assertEqual(next(item for item in separate if item["id"] == items[1]["id"])["entry"]["operation"], "205")

        linked_again = production.save_my_items(self.user["id"], {**base, "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"},
            {"sector": "3400", "status": "EM ATIVIDADE", "default_operation": "101"},
        ]}, item_id=original["id"])
        self.assertEqual([item["id"] for item in linked_again], [item["id"] for item in items])
        self.assertTrue(linked_again[0]["sector_group_id"])
        self.assertEqual(linked_again[0]["sector_group_id"], linked_again[1]["sector_group_id"])
        self.assertEqual(linked_again[1]["entry"]["operation"], "205")

    def test_multiple_sectors_reject_duplicates_and_invalid_batches(self):
        front = self._front()
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
        for sectors in ([], None, {}, [None], [{"sector": "A1", "status": "EM ATIVIDADE"},
                                                {"sector": " a1 ", "status": "SOLO ÚMIDO / TESTE"}],
                        [{"sector": str(index), "status": "EM ATIVIDADE"} for index in range(101)]):
            with self.subTest(sectors=sectors), self.assertRaises(ValueError):
                production.save_my_items(self.user["id"], {**base, "sectors": sectors})
        self.assertEqual(production.list_my_items(self.user["id"], "NRD", "2026-10-19")["items"], [])

    def test_removing_either_linked_sector_preserves_the_other_sector_and_history(self):
        for removed_index in range(2):
            with self.subTest(removed_index=removed_index):
                front = self._front(name=f"FRENTE REMOÇÃO {removed_index}")
                base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
                sectors = [
                    {"sector": "3392", "status": "EM ATIVIDADE", "operation": "101", "observation": "Setor A"},
                    {"sector": "3400", "status": "EM ATIVIDADE", "operation": "205", "observation": "Setor B"},
                ]
                items = production.save_my_items(self.user["id"], {**base, "sectors": sectors})
                removed_id = items[removed_index]["id"]
                remaining_index = 1 - removed_index
                remaining_id = items[remaining_index]["id"]
                payload = {**base, "work_date": "2026-10-20", "removed_sector_ids": [removed_id],
                           "sectors": [{"id": remaining_id, "sector": sectors[remaining_index]["sector"],
                                        "status": "EM ATIVIDADE", "operation": "307"}]}
                with self.assertRaisesRegex(ValueError, "vínculo dos setores mudou"):
                    production.save_my_items(self.user["id"], {**payload, "removed_sector_ids": [remaining_id]},
                                             item_id=items[0]["id"])
                remaining, = production.save_my_items(self.user["id"], payload, item_id=items[0]["id"])
                self.assertEqual(remaining["id"], remaining_id)
                self.assertIsNone(remaining["sector_group_id"])
                self.assertEqual(remaining["entry"]["operation"], "307")
                self.assertEqual(remaining["entry"]["observation"], sectors[remaining_index]["observation"])
                with storage.connection() as conn:
                    self.assertFalse(conn.execute("SELECT is_active FROM production_user_items WHERE id=?",
                                                  (removed_id,)).fetchone()["is_active"])
                    previous = conn.execute("SELECT operation FROM production_daily_entries WHERE user_item_id=?",
                                            (removed_id,)).fetchone()
                    self.assertEqual(previous["operation"], sectors[removed_index]["operation"])

    def test_other_analyst_updates_existing_item_preserving_authorship_notes_and_history(self):
        front = self._front()
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-18"}
        original = production.save_my_item(self.admin["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE",
            "observation": "Observação existente", "changes": "Mudança existente"})
        updated = production.save_my_item(self.user["id"], {**base, "sector": "3392", "status": "SOLO ÚMIDO / TESTE"}, item_id=original["id"])
        self.assertEqual(updated["id"], original["id"])
        self.assertEqual(updated["owner_user_id"], self.admin["id"])
        self.assertEqual(updated["entry"]["updated_by"], self.user["id"])
        self.assertEqual(updated["entry"]["updated_by_name"], "Analista")
        self.assertEqual(updated["entry"]["observation"], "Observação existente")
        next_day = production.save_my_items(self.user["id"], {**base, "work_date": "2026-10-19", "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"}]})[0]
        self.assertEqual(next_day["id"], original["id"])
        self.assertEqual(next_day["entry"]["changes"], "Mudança existente")
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_user_items").fetchone()[0], 1)
            rows = conn.execute("SELECT work_date,created_by,updated_by FROM production_daily_entries ORDER BY work_date").fetchall()
        self.assertEqual([tuple(row) for row in rows], [("2026-10-18", self.admin["id"], self.user["id"]),
                                                     ("2026-10-19", self.user["id"], self.user["id"])])
        with self.assertRaises(PermissionError):
            production.save_my_item(self.viewer["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE"}, item_id=original["id"])

    def test_status_update_reconciles_legacy_duplicates_without_losing_other_sectors(self):
        front = self._front(name="Sulcação", display_style="operation")
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
        original = production.save_my_item(self.admin["id"], {**base, "sector": "3392", "status": "EM ATIVIDADE"})
        other_sector = production.save_my_item(self.admin["id"], {**base, "sector": "3400", "status": "EM ATIVIDADE"})
        # Earlier releases created a personal copy when another analyst updated the same sector.
        with storage.connection() as conn:
            duplicate_id = conn.execute(
                """INSERT INTO production_user_items(owner_user_id,unit_code,service_front_id,position,is_active,created_at,updated_at)
                   VALUES (?,?,?,2,1,1,1)""", (self.user["id"], "NRD", front["id"]),
            ).lastrowid
            conn.execute(
                """INSERT INTO production_daily_entries(work_date,user_item_id,owner_user_id,unit_code,service_front_id,
                   service_name,group_name,display_style,sector,status,created_by,updated_by,created_at,updated_at)
                   SELECT work_date,?,?,unit_code,service_front_id,service_name,group_name,display_style,sector,
                          'SOLO ÚMIDO / TESTE',?,?,created_at,updated_at+1
                   FROM production_daily_entries WHERE user_item_id=?""",
                (duplicate_id, self.user["id"], self.user["id"], self.user["id"], original["id"]),
            )
        # A tab opened before the other analyst's save still edits the original item ID.
        for actor in (self.user, self.admin, self.user):
            updated = production.save_my_item(actor["id"], {**base, "sector": "3392", "status": "PARADO / CRÍTICO"}, item_id=original["id"])
            self.assertEqual(updated["id"], original["id"])
        items = production.list_my_items(self.user["id"], "NRD", base["work_date"], scope="all")["items"]
        self.assertEqual({item["id"] for item in items}, {original["id"], other_sector["id"]})
        self.assertEqual(next(item for item in items if item["id"] == original["id"])["entry"]["status"], "PARADO / CRÍTICO")
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_user_items").fetchone()[0], 3)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_daily_entries WHERE user_item_id=?", (duplicate_id,)).fetchone()[0], 1)
            conn.execute("UPDATE production_user_items SET is_active=1 WHERE id=?", (duplicate_id,))
        production.remove_my_item(self.user["id"], original["id"])
        remaining = production.list_my_items(self.user["id"], "NRD", base["work_date"], scope="all")["items"]
        self.assertEqual([item["id"] for item in remaining], [other_sector["id"]])
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_daily_entries").fetchone()[0], 3)

    def test_stale_operational_edits_preserve_the_other_analysts_changes(self):
        front = self._front()
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-18"}
        row = {"sector": "3392", "status": "EM ATIVIDADE", "observation": "Observação antiga"}
        original = production.save_my_item(self.admin["id"], {**base, **row})
        other = production.save_my_item(self.admin["id"], {**base, **row, "sector": "3400"})
        revisions = {str(item["id"]): item["revision"] for item in (original, other)}
        self.assertTrue(production.save_my_item_note(self.user["id"], original["id"], {
            **base, "field": "observation", "expected": row["observation"], "value": "Observação do outro analista",
        }))
        update = {**row, "id": original["id"], "service_front_id": front["id"], "status": "PARADO / CRÍTICO"}

        with self.assertRaisesRegex(ValueError, "Outro analista alterou"):
            production.save_items_sheet(self.admin["id"], {
                **base, "rows": [update], "removed": [other["id"]], "expected_revisions": revisions,
            })
        with self.assertRaisesRegex(ValueError, "Outro analista alterou"):
            production.save_my_items(self.admin["id"], {
                **base, "sectors": [update], "removed_sector_ids": [], "expected_revisions": revisions,
            }, item_id=original["id"])

        items = {item["id"]: item for item in production.list_my_items(self.admin["id"], "NRD", base["work_date"], scope="all")["items"]}
        self.assertEqual(set(items), {original["id"], other["id"]})
        current = items[original["id"]]
        self.assertEqual(current["entry"]["observation"], "Observação do outro analista")
        self.assertEqual(current["entry"]["status"], row["status"])
        revisions[str(original["id"])] = current["revision"]
        update["observation"] = current["entry"]["observation"]
        saved = production.save_items_sheet(self.admin["id"], {**base, "rows": [update], "expected_revisions": revisions})
        self.assertNotEqual(saved["revisions"][str(original["id"])], current["revision"])

    def test_remove_other_analysts_item_requires_fill_access_to_its_unit(self):
        front = self._front(units=["NRD", "RBR"])
        base = {"service_front_id": front["id"], "work_date": "2026-10-19", "sector": "3392", "status": "EM ATIVIDADE"}
        nrd = production.save_my_item(self.admin["id"], {**base, "unit_code": "NRD"})
        rbr = production.save_my_item(self.admin["id"], {**base, "unit_code": "RBR", "section": "67742"})
        with self.assertRaises(PermissionError):
            production.remove_my_item(self.viewer["id"], nrd["id"])
        with self.assertRaises(PermissionError):
            production.remove_my_item(self.user["id"], rbr["id"])
        production.remove_my_item(self.user["id"], nrd["id"])
        self.assertEqual(production.list_my_items(self.user["id"], "NRD", base["work_date"], scope="all")["items"], [])
        self.assertEqual(len(production.list_my_items(self.admin["id"], "RBR", base["work_date"], scope="all")["items"]), 1)
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM production_daily_entries").fetchone()[0], 2)

    def test_ms_apontamentos_use_the_ctt_section_and_sector_pair(self):
        front = self._front(units=["RBR", "PST"])
        actor = self.admin["id"]
        db.save_sector_base_item("67742", "10", "FAZENDA A", actor)
        db.save_sector_base_item("67743", "10", "FAZENDA B", actor)
        row = {"service_front_id": front["id"], "sector": "10", "status": "EM ATIVIDADE"}
        first = {**row, "section": "67742"}
        second = {**row, "section": "67743"}
        for unit in ("RBR", "PST"):
            with self.subTest(unit=unit):
                base = {"unit_code": unit, "work_date": "2026-10-19"}
                self.assertIn({"sector": "10", "section": "67743", "farm": "FAZENDA B"},
                              production.list_sector_base_entries(actor, unit))
                with self.assertRaisesRegex(ValueError, "Informe a seção"):
                    production.save_my_item(actor, {**base, **row})
                with self.assertRaisesRegex(ValueError, "Informe a seção"):
                    production.save_items_sheet(actor, {**base, "rows": [row]})
                items = production.save_my_items(actor, {**base, **row, "sectors": [first, second]})
                self.assertEqual([item["entry"]["farm"] for item in items], ["FAZENDA A", "FAZENDA B"])
                production.save_items_sheet(actor, {**base, "rows": [first, {**second, "observation": "Conferido"}]})
                active = production.list_my_items(actor, unit, base["work_date"], scope="all")["items"]
                self.assertEqual({item["id"]: item["entry"]["observation"] for item in active},
                                 {items[0]["id"]: "", items[1]["id"]: "Conferido"})
                production.remove_my_item(actor, items[0]["id"])
                remaining = production.list_my_items(actor, unit, base["work_date"], scope="all")["items"]
                self.assertEqual([item["id"] for item in remaining], [items[1]["id"]])

    def test_edit_cannot_merge_two_sectors_or_change_another_units_item(self):
        front = self._front(units=["NRD", "PPT"])
        base = {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-10-19"}
        items = production.save_my_items(self.user["id"], {**base, "sectors": [
            {"sector": "3392", "status": "EM ATIVIDADE"}, {"sector": "3400", "status": "EM ATIVIDADE"}]})
        with self.assertRaisesRegex(ValueError, "já está cadastrado"):
            production.save_my_item(self.user["id"], {**base, "sector": "3400", "status": "EM ATIVIDADE"}, item_id=items[0]["id"])
        with self.assertRaisesRegex(ValueError, "unidade"):
            production.save_my_item(self.user["id"], {**base, "unit_code": "PPT", "sector": "3392", "status": "EM ATIVIDADE"}, item_id=items[0]["id"])

    def test_sector_base_is_read_only_and_fill_permission_is_enforced(self):
        db.save_sector_base_item("3392", "20", "SANTA TEREZINHA II", self.admin["id"])
        before = None
        with storage.connection() as conn:
            before = [tuple(row) for row in conn.execute(
                "SELECT sector,section,description,source,updated_by,updated_at FROM sector_base ORDER BY sector,section"
            )]

        options = production.list_sector_options(self.user["id"], "NRD", "3392")
        self.assertEqual(
            options,
            [
                {"sector": "3392", "section": "10", "farm": "SANTA TEREZINHA"},
                {"sector": "3392", "section": "20", "farm": "SANTA TEREZINHA II"},
            ],
        )
        with storage.connection() as conn:
            after = [tuple(row) for row in conn.execute(
                "SELECT sector,section,description,source,updated_by,updated_at FROM sector_base ORDER BY sector,section"
            )]
        self.assertEqual(after, before)

        front = self._front(name="FRENTE CONSULTA")
        with self.assertRaises(PermissionError):
            production.save_my_item(
                self.viewer["id"],
                {
                    "unit_code": "NRD",
                    "service_front_id": front["id"],
                    "work_date": "2026-10-10",
                    "sector": "3392",
                    "status": "EM ATIVIDADE",
                },
            )

    def test_inactive_catalog_item_keeps_saved_history_and_user_deletion_keeps_daily_snapshot(self):
        front = self._front(name="FRENTE HISTÓRICO")
        saved = production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD",
                "service_front_id": front["id"],
                "work_date": "2026-10-10",
                "sector": "3392",
                "section": "10",
                "farm": "SANTA TEREZINHA",
                "status": "PARADO / CRÍTICO",
                "observation": "Registro preservado",
            },
        )
        production.save_service_front(
            self.admin["id"],
            {
                **front,
                "group_id": front["group_id"],
                "units": ["NRD"],
                "is_active": False,
            },
            front_id=front["id"],
        )
        carried = production.list_my_items(self.user["id"], "NRD", "2026-10-11")["items"][0]
        self.assertFalse(carried["catalog_active"])
        self.assertEqual(carried["entry"]["service_name"] if "service_name" in carried["entry"] else carried["service_name"], "FRENTE HISTÓRICO")

        db.delete_user(self.user["id"], self.admin["id"])
        with storage.connection() as conn:
            row = conn.execute(
                "SELECT user_item_id,owner_user_id,service_name,group_name,sector,status,observation,created_by,updated_by "
                "FROM production_daily_entries WHERE work_date='2026-10-10'"
            ).fetchone()
            self.assertIsNotNone(row)
            self.assertIsNone(row["user_item_id"])
            self.assertIsNone(row["owner_user_id"])
            self.assertIsNone(row["created_by"])
            self.assertIsNone(row["updated_by"])
            self.assertEqual(row["service_name"], "FRENTE HISTÓRICO")
            self.assertEqual(row["sector"], "3392")
            self.assertEqual(row["status"], "PARADO / CRÍTICO")
            self.assertEqual(row["observation"], "Registro preservado")
            storage.check_integrity(conn)

    def test_status_group_upgrade_keeps_existing_statuses_and_renamed_default_groups(self):
        admin_id = self.admin["id"]
        with storage.connection() as conn:
            conn.execute("ALTER TABLE production_statuses DROP COLUMN group_id")
            conn.execute("ALTER TABLE production_status_history DROP COLUMN group_id")
            conn.execute("DROP TABLE production_status_groups")
            original = [tuple(row) for row in conn.execute("SELECT * FROM production_statuses ORDER BY id")]

        db.init_db()
        active_group = next(group for group in production.list_statuses(admin_id, include_groups=True)["groups"]
                            if group["style_key"] == "active")
        production.save_status_group(admin_id, {"name": "Trabalho em campo"}, group_id=active_group["id"])
        db.init_db()

        groups = production.list_statuses(admin_id, include_groups=True)["groups"]
        self.assertEqual(len(groups), 4)
        self.assertEqual(next(group["name"] for group in groups if group["id"] == active_group["id"]), "Trabalho em campo")
        with storage.connection() as conn:
            self.assertEqual(
                [tuple(row) for row in conn.execute("SELECT * FROM production_statuses ORDER BY id")],
                [row + (None,) for row in original],
            )

    def test_status_catalog_allows_deletion_and_preserves_used_status_history(self):
        defaults = production.list_statuses(self.user["id"])["statuses"]
        self.assertEqual([item["name"] for item in defaults], [
            "Em atividade", "Solo úmido", "Aguardando atividade", "Parado"
        ])
        with self.assertRaises(PermissionError):
            production.save_status(self.user["id"], {"name": "Teste", "style_key": "active", "position": 9})

        custom = production.save_status(
            self.admin["id"],
            {"name": "Em deslocamento", "style_key": "waiting", "position": 4, "is_active": True},
        )
        self.assertTrue(custom["code"].startswith("CUSTOM-"))
        updated = production.save_status(
            self.admin["id"],
            {"name": "Em deslocamento / trajeto", "style_key": "wet", "position": 5, "is_active": True},
            status_id=custom["id"],
        )
        self.assertEqual(updated["code"], custom["code"])
        self.assertEqual(updated["style_key"], "wet")

        front = self._front(name="FRENTE STATUS")
        production.save_my_item(
            self.user["id"],
            {
                "unit_code": "NRD",
                "service_front_id": front["id"],
                "work_date": "2026-10-10",
                "sector": "3392",
                "status": custom["code"],
            },
        )
        with self.assertRaises(PermissionError):
            production.delete_status(self.user["id"], custom["id"])

        production.save_status(
            self.admin["id"],
            {"name": updated["name"], "style_key": "wet", "position": 5, "is_active": False},
            status_id=custom["id"],
        )
        current_catalog = production.list_statuses(self.user["id"])
        self.assertNotIn(custom["code"], {item["code"] for item in current_catalog["statuses"]})
        inactive = next(item for item in current_catalog["inactive_statuses"] if item["code"] == custom["code"])
        self.assertEqual(inactive["style_key"], "wet")
        historical = production.list_statuses(self.user["id"], include_inactive=True)["statuses"]
        self.assertEqual(next(item for item in historical if item["code"] == custom["code"])["style_key"], "wet")
        with storage.connection() as conn:
            entries_before = [tuple(row) for row in conn.execute("SELECT * FROM production_daily_entries")]
        production.delete_status(self.admin["id"], custom["id"])
        catalog = production.list_statuses(self.user["id"], include_inactive=True)
        self.assertNotIn(custom["code"], {item["code"] for item in catalog["statuses"]})
        archived = next(item for item in catalog["archived_statuses"] if item["code"] == custom["code"])
        self.assertEqual(archived["name"], updated["name"])
        self.assertEqual(archived["style_key"], "wet")
        self.assertFalse(archived["is_active"])
        with storage.connection() as conn:
            self.assertEqual(entries_before, [tuple(row) for row in conn.execute("SELECT * FROM production_daily_entries")])
            storage.check_integrity(conn)
        with self.assertRaisesRegex(ValueError, "Status não encontrado"):
            production.delete_status(self.admin["id"], custom["id"])
        with self.assertRaisesRegex(ValueError, "status válido"):
            production.save_my_item(self.user["id"], {"unit_code": "NRD", "service_front_id": front["id"],
                "work_date": "2026-10-11", "sector": "3392", "status": custom["code"]})
        replacement = production.save_status(self.admin["id"], {"name": updated["name"], "style_key": "active"})
        self.assertNotEqual(replacement["code"], custom["code"])

        unused = production.save_status(
            self.admin["id"],
            {"name": "Temporário", "style_key": "stopped", "position": 99, "is_active": True},
        )
        production.delete_status(self.admin["id"], unused["id"])
        self.assertFalse(any(item["id"] == unused["id"] for item in production.list_statuses(self.admin["id"], include_inactive=True)["statuses"]))

    def test_deleted_default_status_stays_deleted_after_reinitialization(self):
        statuses = production.list_statuses(self.admin["id"])["statuses"]
        removed = statuses[0]
        production.delete_status(self.admin["id"], removed["id"])
        db.init_db()
        catalog = production.list_statuses(self.admin["id"], include_inactive=True)
        self.assertNotIn(removed["code"], {item["code"] for item in catalog["statuses"]})
        self.assertIn(removed["code"], {item["code"] for item in catalog["archived_statuses"]})
        for status in statuses[1:-1]:
            production.delete_status(self.admin["id"], status["id"])
        with self.assertRaisesRegex(ValueError, "ao menos um status"):
            production.delete_status(self.admin["id"], statuses[-1]["id"])

    def test_default_status_labels_upgrade_preserves_codes_entries_and_custom_names(self):
        front = self._front()
        item = production.save_my_item(self.user["id"], {
            "unit_code": "NRD", "service_front_id": front["id"], "sector": "3392",
            "work_date": "2026-10-22", "status": "SOLO ÚMIDO / TESTE",
        })
        with storage.connection() as conn:
            conn.execute("DELETE FROM main.schema_info WHERE key='production_status_labels_version'")
            conn.execute("UPDATE main.production_statuses SET name='Solo úmido / teste' WHERE code='SOLO ÚMIDO / TESTE'")
            conn.execute("UPDATE main.production_statuses SET name='Parado / crítico' WHERE code='PARADO / CRÍTICO'")
        db.init_db()
        defaults = {status["code"]: status for status in production.list_statuses(self.user["id"])["statuses"]}
        self.assertEqual(defaults["SOLO ÚMIDO / TESTE"]["name"], "Solo úmido")
        self.assertEqual(defaults["PARADO / CRÍTICO"]["name"], "Parado")
        with storage.connection() as conn:
            self.assertEqual(conn.execute("SELECT status FROM production_daily_entries WHERE user_item_id=?",
                                          (item["id"],)).fetchone()[0], "SOLO ÚMIDO / TESTE")
            conn.execute("DELETE FROM main.schema_info WHERE key='production_status_labels_version'")
            conn.execute("UPDATE main.production_statuses SET name='Parada técnica' WHERE code='PARADO / CRÍTICO'")
        db.init_db()
        db.init_db()
        defaults = {status["code"]: status for status in production.list_statuses(self.user["id"])["statuses"]}
        self.assertEqual(defaults["PARADO / CRÍTICO"]["name"], "Parada técnica")
        self.assertEqual(len(defaults), 4)

        custom = production.save_status(self.admin["id"], {"name": "Em teste", "style_key": "wet"})
        with storage.connection() as conn:
            conn.execute("DELETE FROM main.schema_info WHERE key='production_status_labels_version'")
            conn.execute("UPDATE main.production_statuses SET name='Solo úmido / teste' WHERE code='SOLO ÚMIDO / TESTE'")
            conn.execute("UPDATE main.production_statuses SET name='Solo úmido' WHERE id=?", (custom["id"],))
        db.init_db()
        defaults = {status["code"]: status for status in production.list_statuses(self.user["id"])["statuses"]}
        self.assertEqual(defaults[custom["code"]]["name"], "Solo úmido")
        self.assertEqual(defaults["SOLO ÚMIDO / TESTE"]["name"], "Solo úmido / teste")

    def test_status_and_front_unit_validation(self):
        front = self._front(name="FRENTE UNIT", units=["NRD"])
        base = {
            "service_front_id": front["id"],
            "work_date": "2026-10-10",
            "sector": "3392",
            "status": "EM ATIVIDADE",
        }
        with self.assertRaisesRegex(ValueError, "não disponível"):
            production.save_my_item(self.user["id"], {**base, "unit_code": "PPT"})
        with self.assertRaisesRegex(ValueError, "status válido"):
            production.save_my_item(self.user["id"], {**base, "unit_code": "NRD", "status": "QUALQUER"})

        linked = production.save_service_front(self.admin["id"], {
            "name": "frente unit", "group_id": front["group_id"],
            "display_style": "front", "position": 0, "units": ["PPT"],
        })
        self.assertEqual(linked["id"], front["id"])
        self.assertTrue(linked["linked_existing"])
        self.assertEqual(set(linked["units"]), {"NRD", "PPT"})
        nrd = production.save_my_item(self.user["id"], {**base, "unit_code": "NRD"})
        ppt = production.save_my_item(self.user["id"], {
            **base, "unit_code": "PPT", "sector": "4200", "status": "SOLO ÚMIDO / TESTE",
        })
        self.assertNotEqual(nrd["id"], ppt["id"])
        self.assertEqual(production.list_my_items(self.user["id"], "NRD", "2026-10-10")["items"][0]["entry"]["sector"], "3392")
        self.assertEqual(production.list_my_items(self.user["id"], "PPT", "2026-10-10")["items"][0]["entry"]["sector"], "4200")
        with self.assertRaisesRegex(ValueError, "já está disponível"):
            production.save_service_front(self.admin["id"], {
                "name": "FRENTE UNIT", "group_id": front["group_id"],
                "display_style": "front", "units": ["PPT"],
            })


if __name__ == "__main__":
    unittest.main()
