import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.models import database as db
from backend.models import front_equipment as fe
from backend.models import storage
from backend.models.units import initialize_units
from backend.services.front_equipment_import import parse_equipment_file
from tests.test_weighings import xlsx

# SELECT de abertura de O.S.: uma linha por O.S. aberta.
HEADER = ["INSTANCIA", "CD_EQUIPTO", "NO_OS", "DESCRICAO", "DT_ABERTURA", "DT_PREVISAO"]


class FrontEquipmentTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        for name, value in {"DATA_DIR": root, "AUTH_DB_PATH": root / "u.db", "OPERATIONS_DB_PATH": root / "d.db",
                            "LEGACY_DB_PATH": root / "l.db"}.items():
            patcher = patch.object(config, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        db.init_db()
        self.admin = db.create_or_update_admin("Admin", "Admin-pass-42")
        fronts = {"PPT": ["02"], "NRD": ["13", "15"], "RBR": ["402"], "PST": ["401"]}
        initialize_units([{"code": code, "rows": [[front, "", "", "EM ATIVIDADE", ""] for front in fronts[code]]}
                          for code in ("PPT", "NRD", "RBR", "PST")], self.admin["id"])

    def save(self, unit="NRD", **values):
        return fe.save_front_equipment(self.admin, {"unit": unit, **values})

    def orders(self, rows):
        parsed = parse_equipment_file(xlsx([HEADER] + rows), "os.xlsx")
        return fe.import_equipment_orders(self.admin, parsed["records"], filename="os.xlsx")

    def items(self, unit="NRD"):
        return {item["fleet"]: item for item in fe.list_front_equipment(unit)["equipment"]}

    def test_registration_with_implement_front_and_order(self):
        self.save(fleet="5010", kind="Colhedora", front="FT 13", implement="tb 6020")
        self.save(fleet="6030", kind="Transbordo", front="015", status="PARADO", implement="tb 6020")
        self.save(fleet="7001", kind="APOIO", front="")
        self.save(fleet="5012", kind="Colhedora", front="99")
        items = self.items()
        self.assertEqual((items["5010"]["front"], items["5010"]["implement"], items["5010"]["kind"]),
                         ("13", "", "COLHEDORA"))
        self.assertEqual((items["6030"]["kind"], items["6030"]["group"], items["6030"]["implement"]),
                         ("TRATOR TRANSBORDO", "stopped", "TB 6020"))
        self.assertEqual(items["7001"]["front_key"], "")
        self.assertFalse(items["5012"]["front_in_position"])
        self.assertEqual(list(items), ["5010", "6030", "5012", "7001"])  # frentes da posição, depois reserva
        with self.assertRaisesRegex(ValueError, "já está cadastrada"):
            self.save(fleet="5010", kind="Colhedora", front="15")
        with self.assertRaisesRegex(ValueError, "Situação inválida"):
            self.save(fleet="9", kind="Colhedora", status="VOANDO")
        with self.assertRaisesRegex(ValueError, "Frota inválida"):
            self.save(fleet="50@1", kind="Colhedora")

    def test_select_orders_put_equipment_in_maintenance_without_touching_registry(self):
        self.save(fleet="5010", kind="Colhedora", front="13")
        self.save(fleet="6020", kind="Transbordo", front="13", status="AGUARDANDO")
        result = self.orders([
            ["204", "5010", "OS-881", "Mangueira hidráulica estourada", "30/11/2026 08:10:00", "30/11/2026 14:00:00"],
            ["204", "5010", "OS-870", "Revisão", "29/11/2026 08:00:00", ""],
            ["204", "6020", "", "", "", ""],                       # sem O.S. aberta
            ["204", "9999", "OS-900", "Pneu", "", ""],             # frota não cadastrada
            ["999", "1", "OS-1", "x", "", ""],                     # instância desconhecida
        ])
        self.assertEqual(result["units"]["NRD"]["orders"], 3)
        self.assertEqual(result["units"]["NRD"]["maintenance"], 1)
        self.assertEqual(result["units"]["NRD"]["unregistered"], ["9999"])
        items = self.items()
        self.assertEqual((items["5010"]["status"], items["5010"]["group"], items["5010"]["registered_status"]),
                         ("MANUTENÇÃO", "maintenance", "EM ATIVIDADE"))
        self.assertEqual(items["5010"]["bo"]["number"], "OS-881")              # a mais recente
        self.assertEqual([order["number"] for order in items["5010"]["orders"]], ["OS-881", "OS-870"])
        self.assertEqual(items["6020"]["status"], "AGUARDANDO")
        self.assertEqual(fe.list_front_equipment("NRD")["orders_unregistered"][0]["fleet"], "9999")
        # Novo SELECT sem a O.S.: o equipamento volta à situação do cadastro; o cadastro não muda.
        self.orders([["204", "6020", "OS-990", "Embreagem", "", ""]])
        items = self.items()
        self.assertEqual((items["5010"]["status"], items["5010"]["bo"]), ("EM ATIVIDADE", None))
        self.assertEqual(items["6020"]["status"], "MANUTENÇÃO")
        self.assertEqual(sorted(items), ["5010", "6020"])

    def test_select_replaces_only_units_in_file(self):
        self.save(fleet="5010", kind="Colhedora", front="13")
        self.save(unit="PPT", fleet="3001", kind="Caminhão", front="2")
        self.orders([["204", "5010", "OS-1", "a", "", ""], ["201", "3001", "OS-2", "b", "", ""]])
        self.orders([["204", "5010", "OS-3", "c", "", ""]])
        self.assertEqual(self.items()["5010"]["bo"]["number"], "OS-3")
        self.assertEqual(self.items("PPT")["3001"]["bo"]["number"], "OS-2")

    def test_manual_maintenance_and_status_click(self):
        self.save(fleet="8001", kind="APOIO", status="MANUTENÇÃO", bo_number="OS-7", bo_description="Pneu",
                  bo_opened_at=1796000000)
        item = self.items()["8001"]
        self.assertEqual((item["bo"]["number"], item["bo"]["source"]), ("OS-7", "cadastro"))
        result = fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "8001", "status": "EM ATIVIDADE"})
        self.assertIsNone(result["equipment"][0]["bo"])
        # Editar: troca frota e frente; O.S. digitada só fica com manutenção.
        self.save(original_fleet="8001", fleet="8002", kind="APOIO", front="15", status="PARADO", bo_number="OS-9")
        items = self.items()
        self.assertEqual((sorted(items), items["8002"]["front"], items["8002"]["bo"]), (["8002"], "15", None))
        fe.delete_front_equipment(self.admin, "NRD", "8002")
        with self.assertRaises(ValueError):
            fe.delete_front_equipment(self.admin, "NRD", "8002")
        with self.assertRaises(ValueError):
            fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "404", "status": "PARADO"})

    def test_parse_requires_unit_and_fleet_columns(self):
        with self.assertRaises(ValueError):
            parse_equipment_file(xlsx([["NO_OS", "DESCRICAO"], ["1", "x"]]), "a.xlsx")
        with self.assertRaisesRegex(ValueError, "Linha 2"):
            self.orders([["204", "50@1", "OS-1", "x", "", ""]])

    def test_fleet_prefixes_classify_legacy_and_new_records(self):
        self.save(fleet="4301", kind="CAMINHÃO", implement="TB 1", front="13")
        self.save(fleet="4201", implement="TB 2", front="13")
        self.save(fleet="4101", kind="APOIO", implement="JULIETA", front="15")
        self.assertEqual([(item["kind"], item["implement"]) for item in self.items().values()],
                         [("COLHEDORA", ""), ("TRATOR TRANSBORDO", "TB 2"), ("CAMINHÃO", "JULIETA")])
        with storage.connection() as conn:
            conn.execute("UPDATE field_front_equipment SET kind='APOIO', implement='TB ANTIGO' WHERE fleet='4301'")
        self.assertEqual((self.items()["4301"]["kind"], self.items()["4301"]["implement"]), ("COLHEDORA", ""))

    def test_transfer_preserves_equipment_and_orders_and_checks_expected_front(self):
        self.save(fleet="4201", front="13", implement="TB 2", status="MANUTENÇÃO", bo_number="OS MANUAL")
        self.save(unit="PPT", fleet="4201", front="02", status="PARADO")
        self.orders([["204", "4201", "OS-881", "Mangueira", "", ""]])
        before = self.items()["4201"]
        self.assertEqual(fe.list_front_equipment("NRD")["fronts"], [{"key": "13", "label": "13"}, {"key": "15", "label": "15"}])
        transfer = {"unit": "NRD", "fleet": "4201", "expected_front_key": "13", "front": "15"}
        with self.assertRaisesRegex(ValueError, "da unidade selecionada"):
            fe.transfer_front_equipment(self.admin, {**transfer, "front": "02"})
        fe.transfer_front_equipment(self.admin, transfer)
        fe.transfer_front_equipment(self.admin, transfer)
        after = self.items()["4201"]
        self.assertEqual((after["front"], after["front_key"]), ("15", "15"))
        for field in ("kind", "implement", "registered_status", "registered_bo", "orders", "bo"):
            self.assertEqual(after[field], before[field])
        self.assertEqual(self.items("PPT")["4201"]["front"], "02")
        with self.assertRaisesRegex(ValueError, "frente deste equipamento mudou"):
            fe.transfer_front_equipment(self.admin, {**transfer, "front": "0"})
        with self.assertRaisesRegex(ValueError, "frente deste equipamento mudou"):
            self.save(fleet="4201", original_fleet="4201", front="13", expected_front_key="13")
        fe.transfer_front_equipment(self.admin, {**transfer, "expected_front_key": "15", "front": "0"})
        self.assertEqual(self.items()["4201"]["front_key"], "")

    def test_needs_edit_permission(self):
        reader = db.create_user("Leitor", "Leitor-pass-42")
        with storage.auth_connection() as conn:
            conn.execute("INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at) VALUES (?,?,?,?,?) "
                         "ON CONFLICT(user_id,module_key) DO UPDATE SET can_view=excluded.can_view,can_fill=excluded.can_fill",
                         (reader["id"], "dashboard", 1, 1, 1))
        with self.assertRaises(PermissionError):
            fe.save_front_equipment(reader, {"unit": "NRD", "fleet": "1", "kind": "CD"})
        with self.assertRaises(PermissionError):
            fe.import_equipment_orders(reader, [{"unit_code": "NRD", "fleet": "1", "bo_number": "OS-1"}])
        self.assertEqual(fe.list_front_equipment("NRD")["equipment"], [])
        with storage.auth_connection() as conn:
            conn.execute("UPDATE user_module_permissions SET can_view=0,can_fill=0 WHERE user_id=? AND module_key='dashboard'",
                         (reader["id"],))
            conn.execute("INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at) VALUES (?,?,?,?,?)",
                         (reader["id"], "equipment", 1, 1, 1))
        fe.save_front_equipment(reader, {"unit": "NRD", "fleet": "4201", "front": "13"})
        fe.transfer_front_equipment(reader, {"unit": "NRD", "fleet": "4201", "expected_front_key": "13", "front": "15"})
        self.assertEqual(self.items()["4201"]["front"], "15")
        with self.assertRaises(PermissionError):
            fe.delete_front_equipment(reader, "NRD", "4201")
        with self.assertRaises(PermissionError):
            fe.import_equipment_orders(reader, [{"unit_code": "NRD", "fleet": "4201", "bo_number": "OS-1"}])
        with storage.auth_connection() as conn:
            conn.execute("INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at) VALUES (?,?,?,?,?)",
                         (reader["id"], "equipment_delete", 1, 0, 1))
        fe.delete_front_equipment(reader, "NRD", "4201")
        self.assertEqual(self.items(), {})

    def test_custom_status_is_unit_scoped_and_rename_preserves_order(self):
        fe.save_equipment_status_option(self.admin, {"unit": "NRD", "label": "Lubrificação", "group": "maintenance"})
        self.save(fleet="43123", front="13", status="Lubrificação", bo_number="OS-123")
        with self.assertRaisesRegex(ValueError, "Situação inválida"):
            self.save(unit="PPT", fleet="43123", front="02", status="Lubrificação")
        updated = fe.save_equipment_status_option(self.admin, {"unit": "NRD", "label": "Aguardando lubrificação",
            "original_label": "Lubrificação", "group": "maintenance"})
        item, = updated["equipment"]
        self.assertEqual((item["status"], item["group"], item["bo"]["number"]), ("AGUARDANDO LUBRIFICAÇÃO", "maintenance", "OS-123"))
        self.assertIn({"label": "AGUARDANDO LUBRIFICAÇÃO", "group": "maintenance", "custom": True}, updated["statuses"])
        fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "43123", "status": "AGUARDANDO LUBRIFICAÇÃO"})
        with self.assertRaisesRegex(ValueError, "situações padrão"):
            fe.save_equipment_status_option(self.admin, {"unit": "NRD", "label": "NA OFICINA",
                "original_label": "MANUTENÇÃO", "group": "maintenance"})


if __name__ == "__main__":
    unittest.main()
