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

HEADER = ["INSTANCIA", "CD_EQUIPTO", "DE_TIPO", "CD_FREN_TRAN", "SITUACAO", "NO_BO", "DESCRICAO_BO",
          "DT_ABERTURA", "DT_PREVISAO"]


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

    def load(self, rows):
        parsed = parse_equipment_file(xlsx([HEADER] + rows), "equip.xlsx")
        return fe.import_front_equipment(self.admin, parsed["records"], filename="equip.xlsx")

    def test_select_file_fills_units_fronts_and_bo(self):
        result = self.load([
            ["204", "5010", "Colhedora", "13", "Em atividade", "", "", "", ""],
            ["204", "5011", "CD", "FT 13", "", "BO-881", "Mangueira hidráulica estourada",
             "30/11/2026 08:10:00", "30/11/2026 14:00:00"],
            ["204", "6020", "Transbordo", "015", "PARADO", "", "", "", ""],
            ["204", "7001", "Prancha", "", "", "", "", "", ""],          # tipo de fora da lista; sem frente = reserva
            ["204", "5012", "Colhedora", "99", "Em atividade", "", "", "", ""],  # frente fora da posição
            ["201", "3001", "Caminhão", "2", "", "", "", "", ""],
            ["999", "1", "Colhedora", "1", "", "", "", "", ""],          # instância desconhecida
        ])
        self.assertEqual(result["units"]["NRD"], {"equipment": 5, "previous": 0, "maintenance": 1})
        self.assertEqual(result["outside_position"], {"NRD": ["99"]})
        items = {item["fleet"]: item for item in fe.list_front_equipment("NRD")["equipment"]}
        self.assertEqual(items["5011"]["status"], "MANUTENÇÃO")             # B.O. sem situação
        self.assertEqual(items["5011"]["front"], "13")
        self.assertEqual(items["5011"]["bo"]["number"], "BO-881")
        self.assertEqual(items["5011"]["bo"]["description"], "Mangueira hidráulica estourada")
        self.assertTrue(items["5011"]["bo"]["opened_at"] < items["5011"]["bo"]["forecast_at"])
        self.assertIsNone(items["5010"]["bo"])
        self.assertEqual((items["6020"]["kind"], items["6020"]["front"], items["6020"]["group"]),
                         ("TRATOR TRANSBORDO", "15", "stopped"))
        self.assertEqual((items["7001"]["kind"], items["7001"]["front_key"]), ("PRANCHA", ""))
        self.assertFalse(items["5012"]["front_in_position"])
        # Ordem: frentes da posição, tipo (colhedora antes de transbordo) e reserva no fim.
        self.assertEqual([item["fleet"] for item in fe.list_front_equipment("NRD")["equipment"]],
                         ["5010", "5011", "6020", "5012", "7001"])

    def test_new_select_replaces_only_units_in_file(self):
        self.load([["204", "5010", "Colhedora", "13", "", "", "", "", ""],
                   ["201", "3001", "Caminhão", "2", "", "", "", "", ""]])
        self.load([["204", "5099", "Colhedora", "15", "", "", "", "", ""]])
        self.assertEqual([item["fleet"] for item in fe.list_front_equipment("NRD")["equipment"]], ["5099"])
        self.assertEqual([item["fleet"] for item in fe.list_front_equipment("PPT")["equipment"]], ["3001"])

    def test_latest_bo_wins_when_fleet_repeats(self):
        self.load([["204", "5011", "Colhedora", "13", "", "BO-1", "Antigo", "29/11/2026 08:00:00", ""],
                   ["204", "5011", "Colhedora", "13", "", "BO-2", "Novo", "30/11/2026 08:00:00", ""]])
        item = fe.list_front_equipment("NRD")["equipment"][0]
        self.assertEqual(item["bo"]["number"], "BO-2")

    def test_status_click_and_bo_leaves_with_maintenance(self):
        self.load([["204", "5011", "Colhedora", "13", "", "BO-881", "Mangueira", "", ""]])
        result = fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "5011", "status": "EM ATIVIDADE"})
        item = result["equipment"][0]
        self.assertEqual((item["status"], item["bo"], item["source"]), ("EM ATIVIDADE", None, "select"))
        with self.assertRaises(ValueError):
            fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "5011", "status": "VOANDO"})
        with self.assertRaises(ValueError):
            fe.set_front_equipment_status(self.admin, {"unit": "NRD", "fleet": "404", "status": "PARADO"})

    def test_manual_registration_survives_select_and_select_updates_same_fleet(self):
        save = lambda **values: fe.save_front_equipment(self.admin, {"unit": "NRD", **values})
        save(fleet="5010", kind="Colhedora", front="13", status="EM ATIVIDADE")
        save(fleet="8001", kind="APOIO", front="", status="MANUTENÇÃO", bo_number="BO-7", bo_description="Pneu",
             bo_opened_at=1796000000)
        with self.assertRaisesRegex(ValueError, "já está cadastrada"):
            save(fleet="5010", kind="Colhedora", front="15")
        # Editar: troca frente, situação e até a frota; B.O. só fica com manutenção.
        save(original_fleet="8001", fleet="8002", kind="APOIO", front="15", status="PARADO", bo_number="BO-9")
        items = {item["fleet"]: item for item in fe.list_front_equipment("NRD")["equipment"]}
        self.assertNotIn("8001", items)
        self.assertEqual((items["8002"]["front"], items["8002"]["status"], items["8002"]["bo"], items["8002"]["source"]),
                         ("15", "PARADO", None, "cadastro"))
        # O SELECT traz a 5010 (passa a valer o SELECT) e não apaga a 8002 do cadastro.
        self.load([["204", "5010", "Colhedora", "15", "", "BO-1", "Esteira", "", ""],
                   ["204", "5020", "Transbordo", "13", "", "", "", "", ""]])
        self.load([["204", "5010", "Colhedora", "15", "", "BO-1", "Esteira", "", ""]])
        items = {item["fleet"]: item for item in fe.list_front_equipment("NRD")["equipment"]}
        self.assertEqual(sorted(items), ["5010", "8002"])
        self.assertEqual((items["5010"]["source"], items["5010"]["front"], items["5010"]["bo"]["number"]),
                         ("select", "15", "BO-1"))
        fe.delete_front_equipment(self.admin, "NRD", "8002")
        with self.assertRaises(ValueError):
            fe.delete_front_equipment(self.admin, "NRD", "8002")
        with self.assertRaises(ValueError):
            save(fleet="9", kind="Colhedora", front="13", status="VOANDO")

    def test_parse_requires_unit_and_fleet_columns(self):
        with self.assertRaises(ValueError):
            parse_equipment_file(xlsx([["FRENTE", "TIPO"], ["13", "Colhedora"]]), "a.xlsx")
        with self.assertRaises(ValueError):
            self.load([["204", "50@1", "Colhedora", "13", "", "", "", "", ""]])

    def test_needs_edit_permission(self):
        reader = db.create_user("Leitor", "Leitor-pass-42")
        with storage.auth_connection() as conn:
            conn.execute("INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at) VALUES (?,?,?,?,?) "
                         "ON CONFLICT(user_id,module_key) DO UPDATE SET can_view=excluded.can_view,can_fill=excluded.can_fill",
                         (reader["id"], "dashboard", 1, 0, 1))
        with self.assertRaises(PermissionError):
            fe.set_front_equipment_status(reader, {"unit": "NRD", "fleet": "1", "status": "PARADO"})
        with self.assertRaises(PermissionError):
            fe.import_front_equipment(reader, [{"unit_code": "NRD", "fleet": "1", "kind": "CD", "front": "13"}])


if __name__ == "__main__":
    unittest.main()
