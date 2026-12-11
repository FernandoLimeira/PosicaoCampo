"""Polo MS na Posição de Campo: a 2ª coluna é a seção e o setor vai na linha (obrigatório).

O par seção/setor fora da Base de Setores é cadastrado automaticamente com a fazenda da mesma
seção ou, para seção sem cadastro, com a fazenda informada no popup.
"""
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from backend import config
from backend.models import database as db, field_rain as rain, storage

NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=timezone(timedelta(hours=-3))).timestamp())


class MsSectorsTests(unittest.TestCase):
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
        db.initialize_units([{"code": code, "name": definition["name"], "rows": [], "metrics": [], "rain": []}
                             for code, definition in db.UNIT_DEFINITIONS.items()], self.admin["id"])
        db.save_sector_base_item("67698", "1", "ESPERANÇA", self.admin["id"])

    def save(self, code, rows, **extra):
        payload = db.list_units_payload(code)
        unit = next(item for item in payload["units"] if item["code"] == code)
        version = payload["meta"][code]["version"]
        unit = {**unit, "rows": rows, **extra}
        return db.save_unit(unit, db.UNIT_DEFINITIONS[code]["position"], self.admin["id"], version)["unit"]

    def base(self, section):
        with storage.connection() as conn:
            return [(row["section"], row["description"]) for row in conn.execute(
                "SELECT section, description FROM sector_base WHERE sector = ? ORDER BY section", (section,))]

    def sacarose(self, code):
        with storage.connection() as conn:
            return [(row["front"], row["sector"], row["section"]) for row in conn.execute(
                "SELECT front, sector, section FROM sacarose_positions WHERE unit_code = ? ORDER BY front", (code,))]

    def test_ms_row_keeps_sector_and_mirrors_sacarose(self):
        unit = self.save("RBR", [["412", "67698", "", "EM ATIVIDADE", "", "1"]])
        self.assertEqual(unit["rows"], [["412", "67698", "green", "EM ATIVIDADE", "", "1"]])
        self.assertEqual(self.sacarose("RBR"), [("412", "67698", "1")])
        # Polo SP não ganha a coluna do setor.
        ppt = self.save("PPT", [["04", "1535", "", "EM ATIVIDADE", "", "9"]])
        self.assertEqual(ppt["rows"], [["04", "1535", "green", "EM ATIVIDADE", ""]])

    def test_sector_is_required_for_new_or_changed_section(self):
        with self.assertRaisesRegex(ValueError, r"Informe o setor de: Frente 412 \(seção 67698\)"):
            self.save("RBR", [["412", "67698", "", "EM ATIVIDADE", ""]])

    def test_old_rows_without_sector_are_kept_and_use_sacarose(self):
        # Dados de antes da regra: linha sem setor gravada direto.
        with storage.connection() as conn:
            data = json.loads(conn.execute("SELECT data_json FROM units WHERE code='PST'").fetchone()[0])
            data["rows"] = [["401", "67614", "green", "EM ATIVIDADE", ""], ["501", "67698", "green", "EM ATIVIDADE", ""]]
            conn.execute("UPDATE units SET data_json=? WHERE code='PST'", (json.dumps(data),))
            conn.execute("""INSERT INTO sacarose_positions(unit_code,front,sector,section,exclude_image,updated_by,updated_at)
                            VALUES ('PST','501','67698','1',0,?,0)""", (self.admin["id"],))
        unit = self.save("PST", [["401", "67614", "", "PARADA", ""], ["501", "67698", "", "EM ATIVIDADE", ""]])
        # 401 sem alteração de seção continua aceita sem setor; 501 recebe o setor escolhido na Sacarose.
        self.assertEqual([row[5] for row in unit["rows"]], ["", "1"])
        # Mudou a seção sem informar o setor: recusado.
        with self.assertRaisesRegex(ValueError, r"Frente 401 \(seção 67630\)"):
            self.save("PST", [["401", "67630", "", "PARADA", ""], ["501", "67698", "", "EM ATIVIDADE", "", "1"]])

    def test_new_pair_is_registered_with_farm_of_same_section(self):
        self.save("RBR", [["412", "67698", "", "EM ATIVIDADE", "", "3"]])
        self.assertEqual(self.base("67698"), [("1", "ESPERANÇA"), ("3", "ESPERANÇA")])

    def test_sector_with_leading_zero_uses_existing_pair(self):
        unit = self.save("RBR", [["412", "67698", "", "EM ATIVIDADE", "", "01"]])
        self.assertEqual(unit["rows"][0][5], "1")
        self.assertEqual(self.base("67698"), [("1", "ESPERANÇA")])

    def test_unknown_section_needs_farm_from_popup(self):
        with self.assertRaisesRegex(ValueError, "Seção 67614 sem cadastro na Base de Setores: informe a fazenda do setor 2"):
            self.save("PST", [["401", "67614", "", "EM ATIVIDADE", "", "2"]])
        self.assertEqual(self.base("67614"), [])
        self.save("PST", [["401", "67614", "", "EM ATIVIDADE", "", "2"]],
                  sector_farms=[{"section": "67614", "sector": "2", "farm": "  FAZENDA   NOVA "}])
        self.assertEqual(self.base("67614"), [("2", "FAZENDA NOVA")])
        # A fazenda informada não fica gravada na Posição de Campo.
        self.assertNotIn("sector_farms", db.list_units_payload("PST")["units"][0])

    def test_rain_uses_section_and_sector_from_position(self):
        self.save("PST", [["401", "67698", "", "EM ATIVIDADE", "", "1"], ["404", "67698", "", "EM ATIVIDADE", "", "4"]],
                  sector_farms=[{"section": "67698", "sector": "4", "farm": "ESPERANÇA II"}])
        form = rain.field_rain_shift_form("PST", now=NOW)
        self.assertEqual(form["area_label"], "Seção / Setor")
        self.assertEqual([(item["sector"], item["farm"]) for item in form["locations"][1:]],
                         [("67698/1", "ESPERANÇA"), ("67698/4", "ESPERANÇA II")])
        self.assertEqual(form["missing_sections"], [])


if __name__ == "__main__":
    unittest.main()
