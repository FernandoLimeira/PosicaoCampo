import importlib
import io
import json
import re
import time
import tempfile
import unittest
from html.parser import HTMLParser
from http.cookies import SimpleCookie
from pathlib import Path
from unittest.mock import patch

from backend import config


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = []
        self.assets = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if "id" in attrs:
            self.ids.append(attrs["id"])
        if tag == "script" and "src" in attrs:
            self.assets.append(attrs["src"].split("?", 1)[0])
        if tag == "link" and attrs.get("rel") == "stylesheet":
            self.assets.append(attrs["href"].split("?", 1)[0])
        if tag == "img" and attrs.get("src", "").startswith("/"):
            self.assets.append(attrs["src"].split("?", 1)[0])


class PageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        root = Path(cls.temporary.name)
        cls.patches = []
        # Patch before importing the WSGI entry, which initializes the database.
        for module in (config,):
            for name, value in {
                "DATA_DIR": root, "AUTH_DB_PATH": root / "usuarios.db",
                "OPERATIONS_DB_PATH": root / "dados.db", "LEGACY_DB_PATH": root / "legacy.db",
            }.items():
                p = patch.object(module, name, value)
                p.start()
                cls.patches.append(p)
        cls.db = importlib.import_module("backend.models.database")
        cls.application = staticmethod(importlib.import_module("backend.app").application)
        cls.db.init_db()
        cls.admin = cls.db.create_or_update_admin("TestAdmin", "Test-password-42")
        cls.member = cls.db.create_user("TestOperator", "Test-password-42")
        cls.db.initialize_units([
            {"code": code, "name": definition["name"], "rows": [], "metrics": [], "rain": []}
            for code, definition in cls.db.UNIT_DEFINITIONS.items()
        ], cls.admin["id"])
        cls.db.save_sector_base_item("101", "10", "FAZENDA TESTE", cls.admin["id"])
        cls.db.save_sector_base_item("101", "20", "FAZENDA SEGUNDA", cls.admin["id"])

    @classmethod
    def tearDownClass(cls):
        for p in reversed(cls.patches):
            p.stop()
        cls.temporary.cleanup()

    def setUp(self):
        self.cookies = {
            role: f"{config.SESSION_COOKIE}={self.db.create_session(user['id'])}"
            for role, user in (("admin", self.admin), ("member", self.member))
        }

    def request(self, path, *, role=None, method="GET", body=None, cookie=None, overrides=None):
        result = {}

        def start_response(status, headers):
            result["status"] = int(status.split()[0])
            result["headers"] = dict(headers)

        payload = json.dumps(body or {}).encode() if method != "GET" else b""
        environ = {
            "REQUEST_METHOD": method, "PATH_INFO": path, "QUERY_STRING": "",
            "CONTENT_TYPE": "application/json", "CONTENT_LENGTH": str(len(payload)),
            "wsgi.input": io.BytesIO(payload), "wsgi.url_scheme": "https",
            "HTTP_HOST": "test.invalid", "REMOTE_ADDR": "127.0.0.1",
        }
        if role:
            environ["HTTP_COOKIE"] = self.cookies[role]
        if cookie is not None:
            environ["HTTP_COOKIE"] = cookie
        environ.update(overrides or {})
        raw_body = b"".join(self.application(environ, start_response))
        content_type = result["headers"].get("Content-Type", "")
        binary = content_type.startswith("image/") or content_type == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        result["body"] = raw_body if binary else raw_body.decode("utf-8")
        return result

    def complete_password_change(self, cookie, password="Personal-pass-42"):
        response = self.request("/api/auth/change-initial-password", method="POST", cookie=cookie,
                                body={"password": password, "confirmation": password})
        self.assertEqual(response["status"], 200, response["body"])
        return response["headers"]["Set-Cookie"].split(";", 1)[0]

    def test_pages_require_a_session(self):
        for path in ("/", "/sacarose", "/producao", "/setores", "/retornos", "/historico", "/usuarios", "/usuarios/cadastro", "/emitir-posicao-global"):
            with self.subTest(path=path):
                response = self.request(path)
                self.assertEqual(response["status"], 302)
                self.assertEqual(response["headers"]["Location"], "/login")

    def test_harvest_status_catalog_requires_dashboard_edit_and_rejects_duplicates(self):
        from backend.models.module_access import MODULES

        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["dashboard"] = {"view": True, "edit": False}
        viewer = self.db.create_user("HarvestStatusViewer", "Strong-password-42", role="analyst", module_access=modules)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        route = "/api/field-harvest-statuses"
        data = {"label": "Aguardando inspeção", "group": "active"}
        self.assertEqual(self.request(route, method="POST", body=data)["status"], 401)
        self.assertEqual(self.request(route, cookie=cookie, method="POST", body=data)["status"], 403)
        response = self.request(route, role="admin", method="POST", body=data)
        self.assertEqual(response["status"], 201, response["body"])
        status = json.loads(response["body"])["status"]
        self.assertIn(status, json.loads(self.request("/api/units", cookie=cookie)["body"])["field_statuses"])
        for label in (" Aguardando inspecao ", "parado"):
            duplicate = self.request(route, role="admin", method="POST", body={**data, "label": label})
            self.assertEqual(duplicate["status"], 400)

    def test_dashboard_refresh_endpoints_filter_to_the_requested_unit(self):
        for path in ("/api/units", "/api/weighings/summary"):
            with self.subTest(path=path):
                full = self.request(path, role="member")
                scoped = self.request(path, role="member", overrides={"QUERY_STRING": "unit=PST"})
                self.assertEqual((full["status"], scoped["status"]), (200, 200))
                expected = json.loads(full["body"])
                actual = json.loads(scoped["body"])
                self.assertEqual(actual["units"], [unit for unit in expected["units"] if unit["code"] == "PST"])
                if path == "/api/units":
                    self.assertEqual(actual["meta"], {"PST": expected["meta"]["PST"]})
                self.assertEqual(self.request(path, role="member", overrides={"QUERY_STRING": "unit=XYZ"})["status"], 400)
                self.assertEqual(self.request(path, overrides={"QUERY_STRING": "unit=PST"})["status"], 401)

    def test_delivery_pages_menu_and_permissions(self):
        from backend.models.module_access import MODULES
        # A antiga página de resumo virou o painel/relatório da Posição de Campo.
        old = self.request('/entrega-ctt', role='admin')
        self.assertEqual((old['status'], old['headers']['Location']), (302, '/'))
        page = self.request('/entrega-ctt/consultas', role='admin')
        self.assertEqual(page['status'], 200)
        header = page['body'].split('<nav class="section-header"', 1)[1].split('</nav>', 1)[0]
        self.assertEqual(re.findall(r'href="([^"]+)"', header),
                         ['/', '/sacarose', '/ctt/chuva', '/ctt/equipamentos', '/entrega-ctt/consultas'])
        self.assertIn('href="/entrega-ctt/consultas" data-unit-context aria-current="page"', header)
        self.assertIn('id="delivery-query-modal"', page['body'])
        self.assertIn('id="delivery-query-new"', page['body'])
        # A importação da pesagem fica na Posição de Campo, ao lado do Preencher.
        self.assertIn('id="dashboard-import-file"', self.request('/', role='admin')['body'])
        modules = {item['key']: {'view': True, 'edit': False} for item in MODULES}
        viewer = self.db.create_user('DeliveryViewer', 'Test-password-42', module_access=modules)
        viewer_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        viewed = self.request('/entrega-ctt/consultas', cookie=viewer_cookie)
        self.assertEqual(viewed['status'], 200)
        self.assertNotIn('id="delivery-query-new"', viewed['body'])
        self.assertNotIn('id="dashboard-import-file"', self.request('/', cookie=viewer_cookie)['body'])
        self.assertEqual(self.request('/api/delivery/queries', cookie=viewer_cookie, method='POST',
                                      body={'name': 'A', 'sql': 'SELECT 1'})['status'], 403)
        modules['dashboard'] = {'view': False, 'edit': False}
        denied = self.db.create_user('DeliveryDenied', 'Test-password-42', module_access=modules)
        denied_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(denied['id'])}"
        self.assertEqual(self.request('/entrega-ctt/consultas', cookie=denied_cookie)['status'], 403)
        self.assertEqual(self.request('/api/weighings/summary', cookie=denied_cookie)['status'], 200)  # acesso pela emissão
        self.assertNotIn('href="/entrega-ctt/consultas"', self.request('/historico', cookie=denied_cookie)['body'])

    def test_ctt_delete_imported_weighings_is_unit_scoped_and_rejects_stale_confirmation(self):
        from backend.models.module_access import MODULES
        from backend.models.weighings import import_weighings, weighing_summary

        endpoint = "/api/weighings/import"
        base = [{"unit_code": code, "release_no": "1", "front": "05"} for code in ("PPT", "NRD", "RBR", "PST")]
        import_weighings(self.admin["id"], base, filename="primeiro.xlsx")
        previous = weighing_summary()["last_import"]["batch_id"]
        import_weighings(self.admin["id"], base, filename="atual.xlsx")
        batch_id = weighing_summary()["last_import"]["batch_id"]
        payload = {"unit": "NRD", "batch_id": batch_id}

        modules = {item["key"]: {"view": True, "edit": False} for item in MODULES}
        viewer = self.db.create_user("WeighingReader", "Test-password-42", module_access=modules)
        viewer_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        self.assertNotIn('id="dashboard-delete-weighings"', self.request("/", cookie=viewer_cookie)["body"])
        self.assertIn('id="dashboard-delete-weighings"', self.request("/", role="admin")["body"])
        self.assertEqual(self.request(endpoint, method="DELETE", body=payload)["status"], 401)
        self.assertEqual(self.request(endpoint, method="DELETE", cookie=viewer_cookie, body=payload)["status"], 403)
        for invalid in ({"batch_id": batch_id}, {"unit": "NRD"}):
            self.assertEqual(self.request(endpoint, role="admin", method="DELETE", body=invalid)["status"], 400)
        outdated = self.request(endpoint, role="admin", method="DELETE", body={**payload, "batch_id": previous})
        self.assertEqual(outdated["status"], 409)
        self.assertEqual(weighing_summary(unit_code="NRD")["units"][0]["imported_loads"], 1)

        for expected in (1, 0):
            result = self.request(endpoint, role="admin", method="DELETE", body=payload)
            self.assertEqual(result["status"], 200)
            self.assertEqual(json.loads(result["body"])["removed"], expected)
        summary = weighing_summary()
        self.assertEqual({unit["code"]: unit["imported_loads"] for unit in summary["units"]},
                         {"PPT": 1, "NRD": 0, "RBR": 1, "PST": 1})
        self.assertEqual(summary["last_import"]["batch_id"], batch_id)
        for code in ("PPT", "RBR", "PST"):
            self.assertEqual(self.request(endpoint, role="admin", method="DELETE",
                                          body={**payload, "unit": code})["status"], 200)
        self.assertIsNone(weighing_summary()["last_import"])

    def test_field_front_notes_http_flow_and_module_permissions(self):
        from backend.models.module_access import MODULES
        self.assertEqual(self.request('/api/front-notes')['status'], 401)
        self.assertIn('id="field-front-detail-modal"', self.request('/', role='member')['body'])
        modules = {item['key']: {'view': True, 'edit': False} for item in MODULES}
        viewer = self.db.create_user('NotesViewer', 'Test-password-42', module_access=modules)
        viewer_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        modules['dashboard'] = {'view': False, 'edit': False}
        denied = self.db.create_user('NotesDenied', 'Test-password-42', module_access=modules)
        denied_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(denied['id'])}"
        query = {'QUERY_STRING': 'unit=PPT&front=91'}
        original = next(unit for unit in self.db.list_units_payload()['units'] if unit['code'] == 'PPT')
        updated = {**original, 'rows': [['91', '101', 'green', 'EM ATIVIDADE', '']]}
        self.db.save_unit(updated, 0, self.admin['id'])
        try:
            payload = {'unit': 'PPT', 'front': '91', 'sector': '101', 'text': 'Aguardar manutenção'}
            saved = self.request('/api/front-notes', role='member', method='POST', body=payload)
            self.assertEqual(saved['status'], 201, saved['body'])
            note_id = json.loads(saved['body'])['entry']['id']
            viewed = self.request('/api/front-notes', cookie=viewer_cookie, overrides=query)
            self.assertEqual(viewed['status'], 200, viewed['body'])
            open_query = {'QUERY_STRING': 'unit=PPT&front=91&open_only=1'}
            open_notes = self.request('/api/front-notes', cookie=viewer_cookie, overrides=open_query)
            self.assertEqual(open_notes['status'], 200)
            self.assertIn(note_id, [entry['id'] for entry in json.loads(open_notes['body'])['entries']])
            self.assertEqual(self.request('/api/front-notes', cookie=denied_cookie, overrides=open_query)['status'], 403)
            self.assertEqual(self.request('/api/front-notes', role='member', overrides={'QUERY_STRING': 'unit=PPT&front=91&open_only=invalid'})['status'], 400)
            self.assertEqual(self.request('/api/front-notes', cookie=viewer_cookie, method='POST', body=payload)['status'], 403)
            self.assertEqual(self.request(f'/api/front-notes/{note_id}', cookie=viewer_cookie, method='PUT', body={'resolved': True})['status'], 403)
            self.assertEqual(self.request('/api/front-notes', cookie=denied_cookie, overrides=query)['status'], 403)
            result = self.request(f'/api/front-notes/{note_id}', role='admin', method='PUT', body={'resolved': True})
            self.assertEqual(result['status'], 200)
            open_notes = self.request('/api/front-notes', cookie=viewer_cookie, overrides=open_query)
            self.assertNotIn(note_id, [entry['id'] for entry in json.loads(open_notes['body'])['entries']])
            summary = self.request('/api/front-notes', role='member', overrides={'QUERY_STRING': 'unit=PPT'})
            self.assertEqual(json.loads(summary['body'])['summaries']['91']['highlight_count'], 0)
            history = self.request('/api/front-notes', role='member', overrides=query)
            self.assertEqual(json.loads(history['body'])['entries'][0]['text'], payload['text'])
            daily = self.request('/api/history', role='member', overrides={'QUERY_STRING': 'unit=PPT'})
            self.assertEqual(daily['status'], 200)
            daily_entry = next(entry for entry in json.loads(daily['body'])['history'] if entry['id'] == f'front-note:{note_id}')
            self.assertEqual(daily_entry['text'], payload['text'])
            self.assertEqual(daily_entry['user_name'], 'TestOperator')
            self.assertIn(daily_entry['shift'], ('A', 'B', 'C'))
            draft_query = {'QUERY_STRING': 'unit=PPT'}
            draft = self.request('/api/front-notes/shift', role='member', overrides=draft_query)
            self.assertEqual(draft['status'], 200, draft['body'])
            draft_data = json.loads(draft['body'])
            self.assertIn('last_note_id', draft_data)
            only_new = self.request('/api/front-notes/shift', role='member', overrides={
                'QUERY_STRING': f"unit=PPT&after_id={draft_data['last_note_id']}"
            })
            self.assertEqual(json.loads(only_new['body'])['total'], 0)
            self.assertIn(payload['text'], draft_data['suggested_text'])
            self.assertNotIn('TestOperator', draft_data['suggested_text'])
            self.assertEqual(self.request('/api/front-notes/shift', cookie=denied_cookie, overrides=draft_query)['status'], 403)
            self.assertEqual(self.request('/api/front-notes/shift', role='member', overrides={'QUERY_STRING': 'unit=PPT&date=2026-10-22&shift=D'})['status'], 400)
            self.assertEqual(self.request('/api/front-notes/shift', role='member', overrides={'QUERY_STRING': 'unit=PPT&after_id=-1'})['status'], 400)
            self.assertEqual(self.request(f'/api/front-notes/{note_id}', role='member', method='PUT', body={'resolved': 'false'})['status'], 400)
            path = '/api/front-notes/text'
            current = self.request(path, cookie=viewer_cookie, overrides=query)
            self.assertEqual(current['status'], 200)
            self.assertEqual(json.loads(current['body']), {'revision': note_id, 'text': payload['text']})
            changed = {**payload, 'revision': note_id, 'text': 'Texto corrigido'}
            self.assertEqual(self.request(path, cookie=viewer_cookie, method='PUT', body=changed)['status'], 403)
            self.assertEqual(self.request(path, cookie=denied_cookie, overrides=query)['status'], 403)
            edited = self.request(path, role='member', method='PUT', body=changed)
            self.assertEqual(edited['status'], 200, edited['body'])
            self.assertEqual(self.request(path, role='member', method='PUT', body={**changed, 'text': ''})['status'], 409)
            cleared = {**changed, 'revision': json.loads(edited['body'])['revision'], 'text': ''}
            self.assertEqual(self.request(path, role='member', method='PUT', body=cleared)['status'], 200)
            summary = self.request('/api/front-notes', role='member', overrides=draft_query)
            self.assertNotIn('91', json.loads(summary['body'])['summaries'])
        finally:
            self.db.save_unit(original, 0, self.admin['id'])

    def test_presentation_download_permissions_consistency_and_errors(self):
        from backend.services.return_presentation import PPTX_MIME, report_digest
        from tests.test_return_presentation import sample_report
        report = sample_report()
        overrides = {"QUERY_STRING": "unit=PPT&front=02&min_gap=1&digest=" + report_digest(report)}
        self.assertEqual(self.request("/api/return-analysis/presentation", method="POST")["status"], 401)
        with patch("backend.controllers.routes.returns._analyze_return_request", return_value=report) as analyze:
            rejected = self.request("/api/return-analysis/presentation", method="POST", role="member", overrides={**overrides, "HTTP_ORIGIN": "https://untrusted.invalid"})
            self.assertEqual(rejected["status"], 403)
            analyze.assert_not_called()
            missing = self.request("/api/return-analysis/presentation", method="POST", role="member")
            self.assertEqual(missing["status"], 400)
            analyze.assert_not_called()
            for role in ("member", "admin"):
                response = self.request("/api/return-analysis/presentation", method="POST", role=role, overrides=overrides)
                self.assertEqual(response["status"], 200)
                self.assertEqual(response["headers"]["Content-Type"], PPTX_MIME)
                self.assertEqual(response["headers"]["Cache-Control"], "no-store")
                self.assertIn('attachment; filename="analise-mudancas-area-PPT', response["headers"]["Content-Disposition"])
                self.assertTrue(response["body"].startswith(b"PK"))
            conflict = self.request("/api/return-analysis/presentation", method="POST", role="member", overrides={"QUERY_STRING": "digest=" + "0" * 64})
            self.assertEqual(conflict["status"], 409)
            with patch("backend.controllers.routes.returns.generate_return_presentation", side_effect=FileNotFoundError):
                missing_model = self.request("/api/return-analysis/presentation", method="POST", role="member", overrides=overrides)
                self.assertEqual(missing_model["status"], 500)
                self.assertIn("templates/presentations", missing_model["body"])
        self.assertEqual(self.request("/api/return-analysis/presentation", method="GET", role="member")["status"], 404)
        page = self.request("/retornos", role="member")["body"]
        self.assertIn('id="return-generate-presentation"', page)
        self.assertIn('disabled>Gerar apresentação', page)
        self.assertGreater(page.index('id="return-generate-presentation"'), page.index('id="return-other-body"'))
        self.assertEqual(self.request("/templates/presentations/apresentacao_ctt.pptx", role="member")["status"], 404)

    def test_real_upload_analysis_and_presentation_recompute_same_scope(self):
        from xml.sax.saxutils import escape
        from zipfile import ZipFile
        self.db.save_return_analysis_layouts("PST", [{"code": "02", "name": "Frente 02", "equipment": [1001]}], self.admin["id"])
        data = io.BytesIO()
        rows = [("DIA", "SETOR", "COLHEDORA"), ("2026-10-01", "101", "1001"),
                ("2026-10-02", "202", "1001"), ("2026-10-04", "101", "1001")]
        xml_rows = "".join('<row r="%d">%s</row>' % (number, "".join(
            f'<c r="{column}{number}" t="inlineStr"><is><t>{escape(value)}</t></is></c>'
            for column, value in zip("ABC", values))) for number, values in enumerate(rows, 1))
        with ZipFile(data, "w") as z:
            z.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dados" sheetId="1" r:id="rId1"/></sheets></workbook>')
            z.writestr("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
            z.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + xml_rows + '</sheetData></worksheet>')
        boundary = "test-presentation-upload"
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="colheita.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n'.encode()
                + data.getvalue() + f'\r\n--{boundary}--\r\n'.encode())

        def upload(route, query):
            return self.request(route, method="POST", role="member", overrides={
                "QUERY_STRING": query, "CONTENT_TYPE": "multipart/form-data; boundary=" + boundary,
                "CONTENT_LENGTH": str(len(body)), "wsgi.input": io.BytesIO(body),
            })
        analysis = upload("/api/return-analysis/analyze", "unit=PST&front=02&min_gap=1")
        self.assertEqual(analysis["status"], 200, analysis["body"])
        payload = json.loads(analysis["body"])
        self.assertEqual(payload["report"]["unit"]["code"], "PST")
        self.assertEqual(payload["report"]["returns_count"], 1)
        query = "unit=PST&front=02&min_gap=1&digest=" + payload["report_digest"]
        presentation = upload("/api/return-analysis/presentation", query)
        self.assertEqual(presentation["status"], 200)
        self.assertIn("PST-frente-02", presentation["headers"]["Content-Disposition"])
        from backend.services.soil_wet_import import parse_soil_wet_file
        from tests.test_return_analysis_integration import SOIL_HEADERS, soil_row, xlsx
        soil_records = parse_soil_wet_file(xlsx([SOIL_HEADERS, soil_row(unit="PST")]), "solo.xlsx")["records"]
        self.db.import_return_soil_wet_records("PST", soil_records, self.admin["id"])
        self.assertEqual(upload("/api/return-analysis/presentation", query)["status"], 409)
        payload = json.loads(upload("/api/return-analysis/analyze", "unit=PST&front=02&min_gap=1")["body"])
        query = "unit=PST&front=02&min_gap=1&digest=" + payload["report_digest"]
        self.assertEqual(upload("/api/return-analysis/presentation", query)["status"], 200)
        self.db.save_sector_base_item("202", "99", "Fazenda nova", self.admin["id"])
        self.assertEqual(upload("/api/return-analysis/presentation", query)["status"], 409)
        self.db.save_return_analysis_layouts("PST", [
            {"code": "02", "name": "Frente 02", "equipment": [9999]},
            {"code": "03", "name": "Frente 03", "equipment": [1001]},
        ], self.admin["id"])
        changed = upload("/api/return-analysis/presentation", query)
        self.assertEqual(changed["status"], 409)

    def test_presentation_trace_selection_is_validated_against_current_analysis(self):
        from backend.services.return_presentation import report_digest, _plan
        from tests.test_return_presentation import sample_report
        from zipfile import ZipFile
        import xml.etree.ElementTree as ET
        report = sample_report()
        query = "unit=PPT&front=02&min_gap=1&digest=" + report_digest(report)
        with patch("backend.controllers.routes.returns._analyze_return_request", return_value=report):
            for value, selected in (("none", []), ("0", [0])):
                response = self.request("/api/return-analysis/presentation", method="POST", role="member",
                                        overrides={"QUERY_STRING": query + "&traces=" + value})
                self.assertEqual(response["status"], 200, response["body"] if response["status"] != 200 else "")
                with ZipFile(io.BytesIO(response["body"])) as archive:
                    root = ET.fromstring(archive.read("ppt/presentation.xml"))
                    self.assertEqual(len(root.find("{http://schemas.openxmlformats.org/presentationml/2006/main}sldIdLst")), len(_plan(report, selected)))
            for value in ("-1", "999", "0,0", "true", "0&traces=none"):
                with self.subTest(value=value):
                    response = self.request("/api/return-analysis/presentation", method="POST", role="member",
                                            overrides={"QUERY_STRING": query + "&traces=" + value})
                    self.assertEqual(response["status"], 400)
        many = sample_report()
        source = many["returns"][0]
        many["returns"] = [{**source, "sector": index + 1, "days_out": index + 1} for index in range(7)]
        many["returns_count"] = 7
        many["return_sectors_count"] = 7
        many_query = "unit=PPT&front=02&min_gap=1&digest=" + report_digest(many)
        with patch("backend.controllers.routes.returns._analyze_return_request", return_value=many):
            response = self.request("/api/return-analysis/presentation", method="POST", role="member",
                                    overrides={"QUERY_STRING": many_query + "&traces=0,1,2,3,4,5,6"})
            self.assertEqual(response["status"], 200, response["body"] if response["status"] != 200 else "")
        page = self.request("/retornos", role="member")["body"]
        self.assertIn('id="return-trace-options"', page)
        self.assertIn("PowerPoint", page)

    def test_soil_wet_routes_require_auth_and_import_respects_origin_and_unit(self):
        from tests.test_return_analysis_integration import SOIL_HEADERS, soil_row, xlsx
        route = "/api/return-analysis/soil-wet/import"
        self.assertEqual(self.request("/api/return-analysis/soil-wet")["status"], 401)
        self.assertEqual(self.request(route, method="POST")["status"], 401)
        with patch("backend.controllers.routes.returns.parse_soil_wet_file") as parse:
            self.assertEqual(self.request(route, method="POST", role="member", overrides={"HTTP_ORIGIN": "https://untrusted.invalid"})["status"], 403)
            parse.assert_not_called()
        self.assertEqual(self.request("/api/return-analysis/soil-wet", role="member", overrides={"QUERY_STRING": "unit=BAD"})["status"], 400)

        def upload(unit_in_file, selected="NRD"):
            boundary = "soil-upload"
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="solo.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n'.encode()
                    + xlsx([SOIL_HEADERS, soil_row(unit=unit_in_file)]) + f'\r\n--{boundary}--\r\n'.encode())
            return self.request(route, method="POST", role="member", overrides={
                "QUERY_STRING": "unit=" + selected, "CONTENT_TYPE": "multipart/form-data; boundary=" + boundary,
                "CONTENT_LENGTH": str(len(body)), "wsgi.input": io.BytesIO(body),
            })

        self.assertEqual(upload("PPT")["status"], 400)
        self.assertEqual(self.db.get_return_soil_wet_summary("NRD")["records"], 0)
        imported = upload("NRD")
        self.assertEqual(imported["status"], 200, imported["body"])
        self.assertEqual(json.loads(imported["body"])["imported"]["inserted"], 1)
        self.assertEqual(json.loads(upload("NRD")["body"])["imported"]["unchanged"], 1)
        summary = self.request("/api/return-analysis/soil-wet", role="member", overrides={"QUERY_STRING": "unit=NRD"})
        self.assertEqual(json.loads(summary["body"])["summary"]["records"], 1)
        page = self.request("/retornos", role="member")["body"]
        for identifier in ("return-soil-wet-import", "return-soil-wet-file", "return-confirmed-soil-wet-body", "return-generate-presentation"):
            self.assertIn(f'id="{identifier}"', page)

    def test_pages_share_layout_and_assets_exist(self):
        for path in ("/", "/sacarose", "/producao", "/setores", "/retornos", "/historico", "/usuarios", "/emitir-posicao-global"):
            with self.subTest(path=path):
                response = self.request(path, role="admin")
                self.assertEqual(response["status"], 200)
                self.assertEqual(response["headers"]["Cache-Control"], "no-store")
                self.assertIn('aria-label="Navegação principal"', response["body"])
                header_open = '<nav class="section-header"'
                if path in ("/", "/sacarose", "/producao", "/retornos", "/emitir-posicao-global"):
                    before_header, header_and_content = response["body"].split(header_open, 1)
                    header, content = header_and_content.split("</nav>", 1)
                    self.assertEqual(header.count('aria-current="page"'), 1)
                    self.assertNotIn('aria-current="page"', before_header + content)
                else:
                    self.assertEqual(response["body"].count('aria-current="page"'), 1)
                self.assertNotIn("{%", response["body"])
                parser = PageParser()
                parser.feed(response["body"])
                self.assertEqual(len(parser.ids), len(set(parser.ids)), "IDs duplicados")
                for asset in parser.assets:
                    self.assertTrue((config.STATIC_DIR / asset.lstrip("/")).is_file(), asset)
                    self.assertEqual(self.request(asset, role="admin")["status"], 200)

    def test_asset_versions_change_with_scripts_and_templates_without_restarting(self):
        from backend.views import templates as views
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            static = root / "static"
            templates = root / "templates"
            static.mkdir()
            templates.mkdir()
            # Subpastas de static/js também entram na versão dos assets (rglob).
            script = static / "js" / "producao" / "producao.js"
            script.parent.mkdir(parents=True)
            template = templates / "producao.html"
            script.write_text("console.log(1)", encoding="utf-8")
            template.write_text('<input id="production-item-id">', encoding="utf-8")
            with patch.object(views, "STATIC_DIR", static), patch.object(views, "TEMPLATE_DIR", templates):
                original = views.get_asset_version()
                self.assertEqual(original, views.get_asset_version())
                script.write_text("console.log(22)", encoding="utf-8")
                script_version = views.get_asset_version()
                self.assertNotEqual(original, script_version)
                template.write_text('<input id="production-item-id" type="hidden">', encoding="utf-8")
                self.assertNotEqual(script_version, views.get_asset_version())

    def test_sidebar_background_comes_from_single_theme_token(self):
        # O fundo do menu (degradê aprovado em "melhoria no visual") é definido
        # só no token --nav-background; seletores do menu não criam degradês próprios.
        base = (config.STATIC_DIR / "css/base.css").read_text(encoding="utf-8")
        dashboard = (config.STATIC_DIR / "css/pages/dashboard.css").read_text(encoding="utf-8")
        self.assertRegex(base, r"--nav-background:\s*[^;]+;")
        self.assertRegex(base, r"\.app-navbar\s*\{[^}]*background:\s*var\(--nav-background\)")
        for selector, declarations in re.findall(r"([^{}]+)\{([^{}]*)\}", base + dashboard):
            if any(name in selector for name in (".app-navbar", ".nav-", ".unit-selector")):
                self.assertNotIn("gradient(", declarations, selector.strip())

    def test_each_page_only_loads_its_module(self):
        for path, required, excluded in (
            ("/", 'id="operation-form"', 'id="return-analysis-form"'),
            ("/setores", 'id="sector-base-import-form"', 'id="operation-form"'),
            ("/historico", 'id="history-list"', 'id="sector-base-list"'),
            ("/usuarios", 'id="users-list"', 'id="sector-base-list"'),
            ("/retornos", 'id="return-analysis-form"', 'id="operation-form"'),
            ("/sacarose", 'id="sacarose-form"', 'id="operation-form"'),
            ("/producao", 'id="production-entry-form"', 'id="sacarose-form"'),
        ):
            with self.subTest(path=path):
                html = self.request(path, role="admin")["body"]
                self.assertIn(required, html)
                self.assertNotIn(excluded, html)

    def test_management_pages_use_standard_page_layout(self):
        settings_paths = ['/setores', '/historico', '/usuarios']
        for path in settings_paths:
            with self.subTest(path=path):
                html = self.request(path, role='admin')['body']
                self.assertIn('class="module-standard-page ', html)
                sidebar = html.split('aria-label="Navegação principal"', 1)[1].split('</nav>', 1)[0]
                self.assertRegex(sidebar, r'id="settings-link" class="nav-link is-active" href="/setores"')
                header = html.split('<nav class="section-header" aria-label="Ajustes">', 1)[1].split('</nav>', 1)[0]
                self.assertEqual(re.findall(r'href="([^"]+)"', header), settings_paths)
                self.assertIn(f'href="{path}" aria-current="page" id="section-header-label"', header)
                self.assertNotIn('module-page-card', html)
        history = self.request('/historico', role='admin')['body']
        self.assertIn('id="history-pagination"', history)
        self.assertNotIn('history-unit-filter', history)

    def test_sidebar_uses_shared_alignment(self):
        css = (config.STATIC_DIR / "css/base.css").read_text(encoding="utf-8")
        self.assertIn('--nav-item-inset: 12px;', css)
        self.assertIn('--nav-item-gap: 12px;', css)
        for selector in ('.nav-unit-selector-label', '.report-unit-button', '.nav-link', '.nav-logout', '.nav-user-greeting'):
            blocks = re.findall(re.escape(selector) + r'\s*\{([^}]+)\}', css)
            self.assertTrue(blocks, selector)
            self.assertTrue(any('var(--nav-item-inset)' in block for block in blocks), selector)

    def test_action_buttons_share_centered_layout(self):
        css = (config.STATIC_DIR / "css/base.css").read_text(encoding="utf-8")
        selector = ':where(button:not(.nav-link):not(.nav-logout):not(.report-unit-button), .modal-button)'
        declarations = re.search(re.escape(selector) + r'\s*\{([^}]+)\}', css)
        self.assertIsNotNone(declarations)
        for declaration in ('display: inline-flex;', 'align-items: center;', 'justify-content: center;', 'text-align: center;'):
            self.assertIn(declaration, declarations.group(1))
        html = self.request('/usuarios', role='admin')["body"]
        self.assertIn('id="open-user-create"', html)
        self.assertIn('id="user-create-modal"', html)
        self.assertIn('id="create-user-button"', html)

    def test_trace_picker_resets_global_input_size_and_contains_long_content(self):
        css = (config.STATIC_DIR / "css/pages/retornos.css").read_text(encoding="utf-8")

        def declarations(selector):
            block = re.search(re.escape(selector) + r'\s*\{([^}]+)\}', css)
            self.assertIsNotNone(block, selector)
            return block.group(1)

        checkbox = declarations('.return-trace-list input[type="checkbox"]')
        for value in ('width: 16px;', 'height: 16px;', 'padding: 0;'):
            self.assertIn(value, checkbox)
        footer = declarations('.return-presentation-footer')
        self.assertIn('grid-template-columns: minmax(0, 1fr);', footer)
        self.assertIn('max-width: 100%;', footer)
        self.assertIn('min-width: 0;', footer)
        label = declarations('.return-trace-list label')
        self.assertIn('grid-template-columns: 16px minmax(0, 1fr);', label)
        self.assertIn('overflow-wrap: anywhere;', declarations('.return-trace-list label > span'))
        self.assertIn('max-height: 200px;', declarations('.return-trace-list'))
        self.assertIn('overflow-y: auto;', declarations('.return-trace-list'))
        self.assertIn('.return-trace-list { grid-template-columns: 1fr; }', css)
        page = self.request('/retornos', role='member')['body']
        self.assertRegex(page, r'/css/pages/retornos\.css\?v=[A-Za-z0-9_-]+')

    def test_script_dependencies_and_styles_are_scoped(self):
        # Mesma ordem de tests/page_scripts.js (conferida também por tests/test_page_scripts.js).
        core = ["core/format.js", "core/api.js", "core/common.js", "core/dialog.js"]
        production_core = ["producao/production-status-groups.js", "producao/producao.js"]
        rain = core + ["core/date-calendar.js", "core/field-rain.js", "reports-export/shared-drawing.js",
                       "reports-export/rain-export.js", "chuva/chuva.js"]
        expected = {
            "/": core + ["core/date-calendar.js", "core/field-fronts.js", "core/field-indicators.js", "core/sector-base.js", "dashboard/dashboard.js",
                         "dashboard/field-notes.js", "dashboard/editor.js", "dashboard/management-report.js", "dashboard/front-equipment.js", "dashboard/app.js"],
            "/sacarose": core + ["reports-export/shared-drawing.js", "reports-export/sacarose-export.js",
                                 "sacarose/sacarose.js"],
            "/producao": core + ["producao/production-status-groups.js", "producao/production-consolidation.js",
                                 "producao/production-entry.js",
                                 "producao/producao.js", "producao/service-orders.js",
                                 "producao/production-sheet.js", "producao/production-dashboard.js"],
            "/producao/ordens-servico": core + production_core + ["producao/service-orders.js"],
            "/producao/cadastros": core + ["core/date-calendar.js"] + production_core + [
                "producao/production-config.js", "producao/production-rain-points.js", "producao/production-catalog.js"],
            "/producao/consultas": core + production_core + ["producao/production-queries.js"],
            "/producao/fertirrigacao": core + production_core + [
                "producao/production-fert.js", "producao/production-fert-week.js", "producao/production-fert-plan.js",
                "producao/production-fert-fleet.js", "producao/production-fert-allocation.js"],
            "/emitir-posicao-global": core + [
                "core/field-fronts.js", "core/field-indicators.js", "core/field-rain.js", "reports-export/shared-drawing.js", "reports-export/field-report-data.js",
                "reports-export/global-report.js", "reports-export/sacarose-export.js", "reports-export/rain-export.js",
                "producao/production-status-groups.js", "producao/production-consolidation.js",
                "producao/production-export.js", "emissao/emissao.js"],
            "/setores": core + ["setores/setores.js"],
            "/retornos": core + ["retornos/return-analysis.js"],
            "/historico": core + ["historico/historico.js"],
            "/usuarios": core + ["usuarios/usuarios.js"],
            "/entrega-ctt/consultas": core + ["entrega/entrega.js"],
            "/ctt/equipamentos": core + ["core/date-calendar.js", "dashboard/front-equipment.js"],
            "/ctt/chuva": rain,
            "/producao/chuva": rain,
        }
        production_panels = {
            "/producao": "entries",
            "/producao/ordens-servico": "orders",
            "/producao/cadastros": "catalog",
            "/producao/consultas": "queries",
            "/producao/fertirrigacao": "fert",
        }
        for path, scripts in expected.items():
            with self.subTest(path=path):
                html = self.request(path, role="admin")["body"]
                parser = PageParser()
                parser.feed(html)
                self.assertEqual([asset.removeprefix("/js/") for asset in parser.assets if asset.startswith("/js/")], scripts)
                self.assertIn("/css/base.css", parser.assets)
                self.assertNotIn("/css/style.css", parser.assets)
                if path in production_panels:
                    for panel_path, panel in production_panels.items():
                        self.assertEqual(f'id="production-{panel}-panel"' in html, path == panel_path)


    def test_production_page_respects_user_units_and_exposes_popup_workflow(self):
        self.assertEqual(self.request("/producao", role="member")["status"], 403)
        self.assertEqual(self.request("/api/production/catalog", role="member", overrides={"QUERY_STRING": "unit=NRD"})["status"], 403)

        user = self.db.create_user(
            "ProductionAnalyst", "Production-pass-42", role="analyst", base_unit="NRD",
            production_access={
                "enabled": True,
                "permissions": {"fill": True},
                "units": ["NRD", "PPT"],
            },
        )
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(user['id'])}"
        page = self.request("/producao", cookie=cookie)
        self.assertEqual(page["status"], 200)
        for marker in (
            'id="production-entry-modal"', 'id="production-entry-form"', 'id="production-item-id"',
            'data-sector-field="status"',
            'id="production-dashboard"', 'id="production-front-cards"',
            'id="production-front-detail-modal"', 'id="production-group-tabs"',
        ):
            self.assertIn(marker, page["body"])
        # O preenchimento de chuva saiu da Produção (botão, modal e formulário).
        for marker in ('id="production-rain-button"', 'id="production-rain-modal"', 'id="production-daily-form"'):
            self.assertNotIn(marker, page["body"])
        self.assertNotIn('class="production-daily-card"', page["body"])
        # A Produção concentra tudo no painel gerencial: sem a visão Tabela.
        self.assertNotIn('id="production-items-body"', page["body"])
        self.assertNotIn('data-production-view', page["body"])
        self.assertNotIn('id="production-overview"', page["body"])
        # Observações ficam na lateral do Detalhe da frente (sem o popup separado de anotação).
        self.assertNotIn('id="production-note-form"', page["body"])
        self.assertIn('id="production-front-detail-body"', page["body"])
        self.assertNotIn('Configurar status', page["body"])  # status ficam só na página Cadastros
        self.assertNotIn('Configurar nova frente', page["body"])  # frentes também
        self.assertIn('href="/producao"', page["body"])
        # "Ordem de serviço" fica no menu lateral da Produção, com página própria.
        self.assertIn('href="/producao/ordens-servico"', page["body"])
        self.assertNotIn('id="production-orders-panel"', page["body"])
        self.assertIn('id="production-order-modal"', page["body"])
        orders_page = self.request("/producao/ordens-servico", cookie=cookie)
        self.assertEqual(orders_page["status"], 200)
        self.assertIn('id="production-orders-panel" class="production-tab-panel">', orders_page["body"])
        self.assertIn('id="production-order-modal"', orders_page["body"])
        self.assertNotIn('id="production-entries-panel"', orders_page["body"])
        orders_header = orders_page["body"].split('<nav class="section-header"', 1)[1].split('</nav>', 1)[0]
        self.assertIn('href="/producao/ordens-servico" data-unit-context aria-current="page">Ordem de serviço</a>', orders_header)
        self.assertEqual(self.request("/producao/ordens-servico", role="member")["status"], 403)
        # "Cadastros" (grupos, frentes, status e operações) também fica no menu da Produção.
        self.assertIn('href="/producao/cadastros"', page["body"])
        catalog_page = self.request("/producao/cadastros", cookie=cookie)
        self.assertEqual(catalog_page["status"], 200)
        for marker in ("production-status-config-pane", "production-config-pane", "production-front-form",
                       "production-operation-form"):
            self.assertIn(f'id="{marker}"', catalog_page["body"])
            self.assertNotIn(f'id="{marker}"', page["body"])
        self.assertNotIn('data-catalog-tab="responsibility-roles"', catalog_page["body"])
        responsibility_panel = catalog_page["body"].split('data-catalog-section="responsibilities"', 1)[1].split(
            'data-catalog-section="operations"', 1)[0]
        self.assertIn('id="production-responsibility-add"', responsibility_panel)
        self.assertIn('id="production-responsibility-role-add"', responsibility_panel)
        self.assertIn('id="production-responsibility-roles-list"', responsibility_panel)
        self.assertNotIn('id="production-catalog-panel" class="production-tab-panel production-catalog-panel" hidden', catalog_page["body"])
        self.assertEqual(self.request("/producao/cadastros", role="member")["status"], 403)
        # "Consultas SQL" (SELECT das O.S.) também fica no menu da Produção.
        self.assertIn('href="/producao/consultas"', page["body"])
        self.assertIn('id="production-queries-list"', self.request("/producao/consultas", cookie=cookie)["body"])
        self.assertEqual(self.request("/producao/consultas", role="member")["status"], 403)
        self.assertEqual(self.request("/api/production/queries", role="member")["status"], 403)
        self.assertEqual(self.request("/api/production/operations", role="member")["status"], 403)
        # Lista de setores cadastrados para o campo Setor do popup (só com acesso à Produção).
        sectors = self.request("/api/production/sector-base", cookie=cookie, overrides={"QUERY_STRING": "unit=NRD"})
        self.assertEqual(sectors["status"], 200)
        self.assertTrue(any(item["sector"] == "101" for item in json.loads(sectors["body"])["items"]))
        self.assertEqual(self.request("/api/production/sector-base", role="member",
                                      overrides={"QUERY_STRING": "unit=NRD"})["status"], 403)

        emission = self.request('/emitir-posicao-global', cookie=cookie)["body"]
        self.assertIn('id="emit-global-production"', emission)
        self.assertIn('/js/producao/production-export.js', emission)

        access = json.loads(self.request("/api/production/access", cookie=cookie)["body"])["access"]
        self.assertEqual(access["units"], ["PPT", "NRD"])
        self.assertTrue(access["permissions"]["fill"])
        self.assertEqual(self.request("/api/production/catalog", cookie=cookie, overrides={"QUERY_STRING": "unit=RBR"})["status"], 403)

    def test_list_pages_limit_the_response_and_validate_pagination(self):
        for path, key, query in (
            ("/api/sector-base", "items", "search=101"),
            ("/api/history", "history", "unit=PPT&limit=150"),
            ("/api/users", "users", ""),
            ("/api/front-equipment", "equipment", "unit=PPT"),
            ("/api/production/operations", "operations", "include_inactive=1"),
            ("/api/production/catalog/responsibilities", "rules", "unit=PPT"),
            ("/api/delivery/queries", "queries", ""),
            ("/api/production/queries", "queries", ""),
        ):
            with self.subTest(path=path):
                params = f"{query}&page=1&page_size=1".lstrip("&")
                response = self.request(path, role="admin", overrides={"QUERY_STRING": params})
                self.assertEqual(response["status"], 200)
                data = json.loads(response["body"])
                self.assertEqual((data["page"], data["page_size"]), (1, 1))
                self.assertLessEqual(len(data[key]), 1)
                invalid = self.request(path, role="admin", overrides={"QUERY_STRING": params.replace("page_size=1", "page_size=51")})
                self.assertEqual(invalid["status"], 400)

        path = "/api/sector-base"
        first = json.loads(self.request(path, role="admin", overrides={
            "QUERY_STRING": "search=101&page=1&page_size=1"
        })["body"])
        last = json.loads(self.request(path, role="admin", overrides={
            "QUERY_STRING": "search=101&page=999&page_size=1"
        })["body"])
        self.assertEqual((first["filtered_total"], last["page"]), (2, 2))
        self.assertEqual([first["items"][0]["section"], last["items"][0]["section"]], ["10", "20"])

    def test_users_page_denies_non_admin_direct_access(self):
        self.assertEqual(self.request("/usuarios", role="member")["status"], 403)
        self.assertEqual(self.request("/usuarios/cadastro", role="member")["status"], 403)
        for path in ("/", "/sacarose", "/setores", "/retornos", "/historico"):
            html = self.request(path, role="member")["body"]
            self.assertNotIn('href="/usuarios"', html)
            self.assertNotIn('href="/usuarios/cadastro"', html)
            self.assertNotIn('id="users-toggle"', html)
            self.assertNotIn('id="users-flyout"', html)

    def test_admin_users_navigation_is_single_page_and_legacy_link_redirects(self):
        html = self.request('/usuarios', role='admin')["body"]
        self.assertIn('href="/usuarios" aria-current="page"', html)
        self.assertNotIn('users-flyout', html)
        self.assertNotIn('href="/usuarios/cadastro"', html)
        self.assertIn('id="user-create-modal" class="modal-backdrop" hidden', html)
        self.assertIn('id="quick-user-form"', html)
        self.assertIn('id="users-list"', html)
        self.assertIn('id="user-access-modal"', html)
        self.assertEqual(html.count('id="quick-user-form"'), 1)
        legacy = self.request('/usuarios/cadastro', role='admin')
        self.assertEqual(legacy['status'], 302)
        self.assertEqual(legacy['headers']['Location'], '/usuarios?novo=1')

    def test_backup_feature_is_removed(self):
        self.assertEqual(self.request("/api/backup", role="admin", method="POST")["status"], 404)
        self.assertNotIn("create-backup", self.request("/historico", role="admin")["body"])
        self.assertFalse((config.DATA_DIR / "backups").exists())

    def test_user_registration_exposes_profiles_and_optional_email(self):
        html = self.request('/usuarios', role='admin')['body']
        for element_id in ('quick-user-role', 'quick-user-email', 'quick-user-base-unit', 'quick-user-active'):
            self.assertIn(f'id="{element_id}"', html)
        self.assertNotIn('<option value="admin">', html)
        for role, label in (('coordinator', 'Coordenador'), ('analyst', 'Analista')):
            self.assertRegex(html, f'<option value="{role}"[^>]*>{label}</option>')
        for unit in ('PPT','NRD','RBR','PST'):
            self.assertIn(f'<option value="{unit}">', html)
        self.assertIn('type="email"', html)
        self.assertIn('(opcional)', html)

    def test_registered_users_have_standard_access_modal(self):
        html = self.request('/usuarios', role='admin')['body']
        self.assertIn('id="user-access-modal" class="modal-backdrop" hidden', html)
        self.assertIn('role="dialog" aria-modal="true"', html)
        self.assertIn('id="user-access-form"', html)
        self.assertIn('form="user-access-form"', html)
        self.assertNotIn('Histórico de acesso', html)

    def test_role_profiles_are_enforced_by_pages_and_apis_without_unit_restrictions(self):
        for role in ('admin', 'coordinator', 'analyst'):
            profile = {
                'name': 'ApiLevel-' + role, 'password': 'Profile-pass-42', 'role': role,
                'base_unit': 'RBR', 'email': role + '@example.com', 'is_active': True,
            }
            response = self.request('/api/users', role='admin', method='POST', body=profile)
            if role == 'admin':
                self.assertEqual(response['status'], 403)
                self.assertIsNone(self.db.authenticate_user(profile['name'], profile['password']))
                # Criação privilegiada é permitida apenas fora das rotas web.
                created = self.db.create_user(profile['name'], profile['password'], role=role,
                                              base_unit='RBR', email=profile['email'])
            else:
                self.assertEqual(response['status'], 201)
                created = json.loads(response['body'])['user']
            self.assertEqual((created['role'], created['base_unit'], created['email']), (role, 'RBR', role + '@example.com'))
            self.assertNotIn('password_hash', created)
            login = self.request('/api/auth/login', method='POST', body={'name': created['name'], 'password': 'Profile-pass-42'})
            self.assertEqual(login['status'], 200)
            self.assertEqual(json.loads(login['body'])['user']['base_unit'], 'RBR')
            cookie = login['headers']['Set-Cookie'].split(';', 1)[0]
            if role != 'admin':
                cookie = self.complete_password_change(cookie)
            html = self.request('/', cookie=cookie)['body']
            self.assertIn('data-user-base-unit="RBR"', html)
            settings = self.request('/setores', cookie=cookie)['body']
            self.assertEqual('href="/usuarios"' in settings, role == 'admin')
            for page in ('/', '/sacarose', '/retornos', '/emitir-posicao-global'):
                self.assertEqual(self.request(page, cookie=cookie)['status'], 200)
            data = json.loads(self.request('/api/units', cookie=cookie)['body'])
            self.assertEqual({unit['code'] for unit in data['units']}, {'PPT','NRD','RBR','PST'})
            if role == 'admin':
                self.assertEqual(self.request('/usuarios/cadastro', cookie=cookie)['status'], 302)
                self.assertEqual(self.request('/api/users', cookie=cookie)['status'], 200)
            else:
                for page in ('/usuarios', '/usuarios/cadastro', '/api/users'):
                    self.assertEqual(self.request(page, cookie=cookie)['status'], 403)
                self.assertEqual(self.request('/api/users', cookie=cookie, method='POST', body={
                    'name':'Escalation-' + role, 'password':'Profile-pass-42', 'role':'admin',
                })['status'], 403)
                for path, method, body in (
                    (f"/api/users/{self.admin['id']}/active", 'PUT', {'is_active':False}),
                    (f"/api/users/{self.admin['id']}/password", 'PUT', {'password':'Profile-pass-42'}),
                    (f"/api/users/{self.admin['id']}", 'DELETE', {}),
                ):
                    self.assertEqual(self.request(path, cookie=cookie, method=method, body=body)['status'], 403)

    def test_users_api_validates_profile_fields_and_active_status(self):
        for invalid in ({'role':'super-admin'}, {'role':[]}, {'base_unit':'XXX'},
                        {'email':'invalid'}, {'email':None}, {'is_active':'false'}):
            response = self.request('/api/users', role='admin', method='POST', body={
                'name':'InvalidApiProfile', 'password':'Profile-pass-42', **invalid,
            })
            self.assertEqual(response['status'], 400, invalid)
        self.assertEqual(self.request('/api/users', method='POST', body={})['status'], 401)
        created = json.loads(self.request('/api/users', role='admin', method='POST', body={
            'name':'ApiInactive', 'password':'Profile-pass-42', 'role':'analyst',
            'base_unit':'PST', 'is_active':False,
        })['body'])['user']
        user_id = created['id']
        self.assertFalse(created['is_active'])
        credentials = {'name':created['name'], 'password':'Profile-pass-42'}
        self.assertEqual(self.request('/api/auth/login', method='POST', body=credentials)['status'], 401)
        self.assertEqual(self.request(f'/api/users/{user_id}/active', role='admin', method='PUT', body={'is_active':True})['status'], 200)
        login = self.request('/api/auth/login', method='POST', body=credentials)
        self.assertEqual(login['status'], 200)
        cookie = self.complete_password_change(login['headers']['Set-Cookie'].split(';', 1)[0])
        self.assertEqual(self.request('/api/auth/me', cookie=cookie)['status'], 200)
        self.assertEqual(self.request(f'/api/users/{user_id}/active', role='admin', method='PUT', body={'is_active':False})['status'], 200)
        self.assertEqual(self.request('/api/auth/me', cookie=cookie)['status'], 401)
        self.assertEqual(self.request(f"/api/users/{self.admin['id']}/active", role='admin', method='PUT', body={'is_active':False})['status'], 400)

    def test_admins_only_see_their_own_admin_account_and_cannot_mutate_other_admins(self):
        other = self.db.create_user('HiddenAdmin', 'Hidden-admin-pass-42', role='admin', email='hidden-admin@example.com')
        inactive = self.db.create_user('HiddenInactiveAdmin', 'Hidden-admin-pass-42', role='admin', is_active=False)
        token = self.db.create_session(other['id'])
        cookie = f"{config.SESSION_COOKIE}={token}"
        for role, own_id, cookies in (('admin', self.admin['id'], None), (None, other['id'], cookie)):
            response = self.request('/api/users', role=role, cookie=cookies)
            self.assertEqual(response['status'], 200)
            visible = json.loads(response['body'])['users']
            self.assertEqual([u['id'] for u in visible if u['role']=='admin'], [own_id])
            self.assertIn(self.member['id'], {u['id'] for u in visible})
            self.assertNotIn('HiddenInactiveAdmin', response['body'])
            if role == 'admin':
                self.assertNotIn('HiddenAdmin', response['body'])
                self.assertNotIn('hidden-admin@example.com', response['body'])
        # Parâmetros enviados pelo cliente não podem escolher o administrador visível.
        forged = self.request('/api/users', role='admin', overrides={'QUERY_STRING': f'current_user_id={other["id"]}&role=admin'})
        self.assertNotIn('HiddenAdmin', forged['body'])
        for hidden in (other, inactive):
            for suffix, method, body in (
                ('/active','PUT',{'is_active':False}),
                ('/active','PUT',{'is_active':True}),
                ('/password','PUT',{'password':'Changed-pass-42'}),
                ('','DELETE',{}),
            ):
                response = self.request(f'/api/users/{hidden["id"]}{suffix}', role='admin', method=method, body=body)
                self.assertEqual(response['status'], 400)
                self.assertEqual(json.loads(response['body'])['error'], 'Usuário não encontrado.')
        self.assertEqual(self.db.get_user_by_session(token)['id'], other['id'])
        self.assertIsNotNone(self.db.authenticate_user(other['name'], 'Hidden-admin-pass-42'))
        self.assertFalse(next(u for u in self.db.list_users(inactive['id']) if u['id']==inactive['id'])['is_active'])

    def test_navigation_reports_unit_filter_and_footer(self):
        for path in ("/", "/sacarose", "/retornos", "/setores", "/emitir-posicao-global"):
            html = self.request(path, role="member")["body"]
            parser = PageParser()
            parser.feed(html)
            self.assertEqual(parser.ids.count("report-unit"), 1)
            sidebar = html.split('aria-label="Navegação principal"', 1)[1].split('</nav>', 1)[0]
            self.assertEqual(sidebar.count('class="nav-brand"'), 1)
            self.assertLess(sidebar.index('class="nav-brand"'), sidebar.index('class="nav-unit-selector"'))
            self.assertLess(sidebar.index('class="nav-unit-selector"'), sidebar.index('class="nav-actions"'))
            self.assertLess(sidebar.index('class="nav-actions"'), sidebar.index('class="nav-user"'))
            footer = sidebar.split('class="nav-user"', 1)[1]
            self.assertNotIn('class="nav-brand"', footer)
            for element_id in ('greeting', 'today', 'current-time', 'logout-button'):
                self.assertIn(f'id="{element_id}"', footer)
            self.assertIn('class="menu-icon"', footer)
            self.assertIn('</svg><span>Ajustes</span>', sidebar)
            for label in ('Cadastro de Setores', 'Histórico', 'Usuários'):
                self.assertNotIn(f'<span>{label}</span>', sidebar)
            self.assertIn('</svg><span>Sair</span>', footer)
            self.assertNotIn('<select id="report-unit"', html)
            self.assertEqual(re.findall(r'data-report-unit="([A-Z]+)"', html), ['PPT', 'NRD', 'RBR', 'PST'])
            self.assertNotIn('<details class="nav-report-group"', html)
            self.assertRegex(sidebar, r'id="reports-link"[^>]*href="/emitir-posicao-global"')
            self.assertNotIn('id="reports-flyout"', html)
            self.assertNotIn("COA · COCAL · SAFRA 2026", html)
            self.assertNotIn("Segurança · Qualidade · Pessoas · Resultados", html)
            self.assertNotIn('>Emissão Global</span>', sidebar)
            if path in ('/retornos', '/emitir-posicao-global'):
                header = html.split('<nav class="section-header"', 1)[1].split('</nav>', 1)[0]
                self.assertEqual(re.findall(r'href="([^"]+)"', header), ['/emitir-posicao-global', '/retornos'])
                for label in ('Análise de mudanças de área', 'Emissão Global'):
                    self.assertIn(f'>{label}</a>', header)
                self.assertIn(f'href="{path}" data-unit-context aria-current="page"', header)
            self.assertRegex(sidebar, r'id="ctt-link"[^>]*href="/"')
            self.assertNotIn('id="ctt-flyout"', html)
            if path in ('/', '/sacarose'):
                header = html.split('<nav class="section-header"', 1)[1].split('</nav>', 1)[0]
                self.assertIn('>Posição de Campo</a>', header)
                self.assertIn('>Sacarose</a>', header)
                self.assertIn(f'href="{path}" data-unit-context aria-current="page"', header)
            self.assertNotIn('>Painel</a>', html)
        emission = self.request('/emitir-posicao-global', role='member')["body"]
        self.assertIn('id="emit-global-position"', emission)
        self.assertIn('id="emit-global-sacarose"', emission)
        self.assertNotIn('id="emit-global-production"', emission)
        self.assertNotIn('id="operation-form"', emission)
        self.assertNotIn('id="export-unit-image"', self.request('/', role='member')["body"])
        # A emissão individual foi adicionada à Sacarose depois da navegação global.
        self.assertIn('id="export-sacarose-unit"', self.request('/sacarose', role='member')["body"])

    def test_auth_api_uses_users_store_and_creates_valid_session(self):
        response = self.request("/api/auth/login", method="POST", body={"name": "TestAdmin", "password": "Test-password-42"})
        self.assertEqual(response["status"], 200)
        token = response["headers"]["Set-Cookie"].split(";", 1)[0].split("=", 1)[1]
        self.assertEqual(self.db.get_user_by_session(token)["id"], self.admin["id"])
        denied = self.request("/api/auth/login", method="POST", body={"name": "TestAdmin", "password": "wrong-password"})
        self.assertEqual(denied["status"], 401)

    def test_temporary_password_requires_change_before_pages_and_apis(self):
        user = {"name": "FirstLogin", "password": "Temporary-pass-42"}
        created = self.request("/api/users", role="admin", method="POST", body=user)
        self.assertEqual(created["status"], 201)
        self.assertTrue(json.loads(created["body"])["user"]["require_password_change"])
        self.assertEqual(self.request("/alterar-senha")["headers"]["Location"], "/login")
        endpoint = "/api/auth/change-initial-password"
        self.assertEqual(self.request(endpoint, method="POST")["status"], 401)

        login = self.request("/api/auth/login", method="POST", body={**user, "remember_me": True})
        self.assertEqual(json.loads(login["body"])["landing_page"], "/alterar-senha")
        old_cookie = login["headers"]["Set-Cookie"].split(";", 1)[0]
        for path in ("/", "/login", "/producao/fertirrigacao"):
            self.assertEqual(self.request(path, cookie=old_cookie)["headers"]["Location"], "/alterar-senha")
        for path, method in (("/api/auth/me", "GET"), ("/api/units/PPT", "PUT")):
            self.assertEqual(self.request(path, method=method, cookie=old_cookie)["status"], 403)
        html = self.request("/alterar-senha", cookie=old_cookie)["body"]
        self.assertIn('id="password-confirmation"', html)
        self.assertNotIn('id="remember-me"', html)
        self.assertEqual(self.request("/js/login.js", cookie=old_cookie)["status"], 200)

        for password, confirmation in (("short", "short"), (user["password"], user["password"]), ("Personal-pass-42", "Mismatch-42")):
            response = self.request(endpoint, method="POST", cookie=old_cookie,
                                    body={"password": password, "confirmation": confirmation})
            self.assertEqual(response["status"], 400, response["body"])

        new_password = "Personal-pass-42"
        changed = self.request(endpoint, method="POST", cookie=old_cookie,
                               body={"password": new_password, "confirmation": new_password})
        self.assertEqual(changed["status"], 200, changed["body"])
        self.assertEqual(json.loads(changed["body"])["landing_page"], "/")
        new_cookie = changed["headers"]["Set-Cookie"]
        self.assertIn("Max-Age=", new_cookie)
        new_cookie = new_cookie.split(";", 1)[0]
        self.assertNotEqual(old_cookie, new_cookie)
        self.assertEqual(self.request("/api/auth/me", cookie=old_cookie)["status"], 401)
        self.assertEqual(self.request("/api/auth/me", cookie=new_cookie)["status"], 200)
        self.assertEqual(self.request(endpoint, method="POST", cookie=new_cookie)["status"], 403)
        self.assertEqual(self.request("/api/auth/login", method="POST", body=user)["status"], 401)
        login = self.request("/api/auth/login", method="POST", body={**user, "password": new_password})
        self.assertEqual(json.loads(login["body"])["landing_page"], "/")

        user_id = json.loads(created["body"])["user"]["id"]
        reset = self.request(f"/api/users/{user_id}/password", role="admin", method="PUT",
                             body={"password": "Reset-pass-42"})
        self.assertEqual(reset["status"], 200)
        login_cookie = login["headers"]["Set-Cookie"].split(";", 1)[0]
        self.assertEqual(self.request("/api/auth/me", cookie=login_cookie)["status"], 401)
        login = self.request("/api/auth/login", method="POST", body={**user, "password": "Reset-pass-42"})
        self.assertEqual(json.loads(login["body"])["landing_page"], "/alterar-senha")

    def test_login_and_its_assets_are_public(self):
        response = self.request("/login")
        self.assertEqual(response["status"], 200)
        for removed in ("COCAL", "CONTROLE OPERACIONAL", "As contas são criadas pelo Administrador.",
                        "Usuários autorizados acessam PPT, NRD, RBR e PST.", "atualizada",
                        "Precisa de acesso? Solicite sua conta ao Administrador.", "auth-brand", "auth-agro-"):
            self.assertNotIn(removed, response["body"])
        self.assertIn('class="auth-visual-title">Posição<br />de Campo</h2>', response["body"])
        self.assertIn('<label for="name">Usuário</label>', response["body"])
        self.assertIn('Use seu usuário e senha', response["body"])
        self.assertIn('class="auth-leaf-mark"', response["body"])
        self.assertIn('class="auth-input-icon"', response["body"])
        self.assertIn('src="/login/imagem.webp"', response["body"])
        self.assertNotIn('aria-label="Navegação principal"', response["body"])
        self.assertIn('id="remember-me"', response["body"])
        self.assertIn('id="toggle-password"', response["body"])
        self.assertIn('aria-label="Mostrar senha"', response["body"])
        self.assertIn('aria-pressed="false"', response["body"])
        parser = PageParser()
        parser.feed(response["body"])
        for asset in parser.assets:
            self.assertEqual(self.request(asset)["status"], 200, asset)
        photo = self.request("/login/imagem.webp")
        self.assertEqual(photo["headers"]["Content-Type"], "image/webp")
        self.assertEqual(photo["body"][:4], b"RIFF")
        self.assertEqual(photo["body"][8:12], b"WEBP")
        self.assertEqual(photo["body"], self.request("/assets/login-field-sunrise-v1.webp")["body"])

    def login(self, *, remember_me=False, cookie=None, overrides=None):
        response = self.request("/api/auth/login", method="POST", body={
            "name": "TestAdmin", "password": "Test-password-42", "remember_me": remember_me,
        }, cookie=cookie, overrides=overrides)
        self.assertEqual(response["status"], 200)
        cookies = SimpleCookie()
        cookies.load(response["headers"]["Set-Cookie"])
        self.cookies["admin"] = f"{config.SESSION_COOKIE}={cookies[config.SESSION_COOKIE].value}"
        return response, cookies[config.SESSION_COOKIE]

    def test_session_cookie_without_remember_me_and_persistent_cookie_with_it(self):
        from backend.models.storage import auth_connection
        from backend.models.security import token_digest
        for remember, lifetime in ((False, config.SESSION_TTL_SECONDS), (True, config.REMEMBER_SESSION_TTL_SECONDS)):
            with self.subTest(remember=remember):
                response, cookie = self.login(remember_me=remember)
                self.assertEqual(cookie["max-age"], str(lifetime) if remember else "")
                self.assertEqual(cookie["expires"], "")
                self.assertTrue(cookie["httponly"])
                self.assertTrue(cookie["secure"])
                self.assertEqual(cookie["samesite"], "Strict")
                self.assertEqual(cookie["path"], "/")
                self.assertEqual(response["headers"]["Cache-Control"], "no-store")
                self.assertNotIn("Test-password-42", response["body"])
                user = json.loads(response["body"])["user"]
                self.assertNotIn("password", user)
                self.assertNotIn("password_hash", user)
                with auth_connection() as conn:
                    row = conn.execute("SELECT token_hash, created_at, expires_at FROM sessions WHERE token_hash=?", (token_digest(cookie.value),)).fetchone()
                    self.assertEqual(row["expires_at"] - row["created_at"], lifetime)
                    self.assertNotEqual(row["token_hash"], cookie.value)

    def test_remembered_session_survives_reinitialization_and_logout_revokes_it(self):
        _, cookie = self.login(remember_me=True)
        request_cookie = f"{config.SESSION_COOKIE}={cookie.value}"
        self.db.init_db()
        self.assertEqual(self.request("/api/auth/me", cookie=request_cookie)["status"], 200)
        self.assertEqual(self.request("/login", cookie=request_cookie)["headers"]["Location"], "/")
        logout = self.request("/api/auth/logout", method="POST", cookie=request_cookie)
        self.assertEqual(logout["status"], 200)
        self.assertIn("Max-Age=0", logout["headers"]["Set-Cookie"])
        self.assertIsNone(self.db.get_user_by_session(cookie.value))
        self.assertEqual(self.request("/api/auth/me", cookie=request_cookie)["status"], 401)
        self.assertEqual(self.request("/", cookie=request_cookie)["headers"]["Location"], "/login")

    def test_expired_and_forged_sessions_cannot_access_data(self):
        from backend.models.storage import auth_connection
        from backend.models.security import token_digest
        _, cookie = self.login(remember_me=True)
        with auth_connection() as conn:
            conn.execute("UPDATE sessions SET expires_at=? WHERE token_hash=?", (int(time.time()) - 1, token_digest(cookie.value)))
        for token in (cookie.value, "forged-session"):
            self.assertEqual(self.request("/api/auth/me", cookie=f"{config.SESSION_COOKIE}={token}")["status"], 401)

    def test_new_login_rotates_the_session_and_can_disable_remember_me(self):
        _, old_cookie = self.login(remember_me=True)
        _, new_cookie = self.login(cookie=f"{config.SESSION_COOKIE}={old_cookie.value}")
        self.assertNotEqual(old_cookie.value, new_cookie.value)
        self.assertIsNone(self.db.get_user_by_session(old_cookie.value))
        self.assertIsNotNone(self.db.get_user_by_session(new_cookie.value))
        self.assertEqual(new_cookie["max-age"], "")

    def test_login_on_another_device_revokes_first_device_and_preserves_latest_on_failed_login(self):
        _, first = self.login(remember_me=True, overrides={"HTTP_USER_AGENT": "Device A", "REMOTE_ADDR": "192.0.2.10"})
        first_cookie = f"{config.SESSION_COOKIE}={first.value}"
        _, second = self.login(overrides={"HTTP_USER_AGENT": "Device B", "REMOTE_ADDR": "192.0.2.20"})
        second_cookie = f"{config.SESSION_COOKIE}={second.value}"
        self.assertEqual(self.request('/api/auth/me', cookie=first_cookie)['status'], 401)
        self.assertEqual(self.request('/api/units', cookie=first_cookie)['status'], 401)
        self.assertEqual(self.request('/api/production/my-items/batch', cookie=first_cookie, method='POST')['status'], 401)
        self.assertEqual(self.request('/api/auth/me', cookie=second_cookie)['status'], 200)
        self.assertEqual(self.request('/api/auth/me', role='member')['status'], 200)
        failed = self.request('/api/auth/login', method='POST', body={'name': 'TestAdmin', 'password': 'wrong-password'})
        self.assertEqual(failed['status'], 401)
        self.assertEqual(self.request('/api/auth/me', cookie=second_cookie)['status'], 200)
        self.request('/api/auth/logout', cookie=first_cookie, method='POST')
        self.assertEqual(self.request('/api/auth/me', cookie=second_cookie)['status'], 200)

    def test_remember_me_requires_a_json_boolean(self):
        for invalid in ("false", "true", 0, 1, None, []):
            response = self.request("/api/auth/login", method="POST", body={
                "name": "TestAdmin", "password": "Test-password-42", "remember_me": invalid,
            })
            self.assertEqual(response["status"], 400)
            self.assertNotIn("Set-Cookie", response["headers"])

    def test_http_local_and_https_proxy_login_cookies(self):
        _, cookie = self.login(overrides={"wsgi.url_scheme": "http"})
        self.assertFalse(cookie["secure"])
        _, cookie = self.login(overrides={"wsgi.url_scheme": "http", "HTTP_X_FORWARDED_PROTO": "https"})
        self.assertTrue(cookie["secure"])

    def test_cross_site_login_is_rejected(self):
        response = self.request("/api/auth/login", method="POST", body={
            "name": "TestAdmin", "password": "Test-password-42", "remember_me": True,
        }, overrides={"HTTP_ORIGIN": "https://untrusted.invalid"})
        self.assertEqual(response["status"], 403)
        self.assertNotIn("Set-Cookie", response["headers"])

    def test_deactivation_and_password_reset_revoke_remembered_sessions(self):
        member = self.db.create_user("RememberedUser", "Remembered-pass-42")
        token = self.db.create_session(member["id"], remember_me=True)
        self.db.set_user_active(member["id"], False, self.admin["id"])
        self.assertIsNone(self.db.get_user_by_session(token))
        with self.assertRaises(ValueError):
            self.db.create_session(member["id"], remember_me=True)
        self.db.set_user_active(member["id"], True, self.admin["id"])
        token = self.db.create_session(member["id"], remember_me=True)
        self.db.reset_user_password(member["id"], "Reset-password-42", self.admin["id"])
        self.assertIsNone(self.db.get_user_by_session(token))
        self.assertIsNone(self.db.authenticate_user("RememberedUser", "Remembered-pass-42"))
        self.assertIsNotNone(self.db.authenticate_user("RememberedUser", "Reset-password-42"))

    def test_template_escapes_user_values(self):
        from backend.views.templates import render_template
        html = render_template("index.html", user={"id": 1, "role": "user", "name": '<script>alert("x")</script>'}, page="dashboard").decode()
        self.assertNotIn('<script>alert("x")</script>', html)
        self.assertIn("&lt;script&gt;", html)

    def test_template_and_source_files_are_not_public(self):
        for path in ("/templates/base.html", "/base.html", "/css/../../backend/config.py", "/css/../js/core/common.js"):
            self.assertEqual(self.request(path, role="admin")["status"], 404, path)


    def _restore_sector_base_after_test(self):
        """Os testes que apagam a base restauram os setores usados pelos demais testes."""
        from backend.models.sectors import clear_sector_base
        snapshot = [(item["sector"], item["section"], item["description"]) for item in self.db.list_sector_base()]

        def restore():
            clear_sector_base(self.admin["id"])
            for sector, section, description in snapshot:
                self.db.save_sector_base_item(sector, section, description, self.admin["id"])
        self.addCleanup(restore)
        return len(snapshot)

    def test_audit_hardening_headers_cache_and_upload_permission(self):
        # Importar O.S. sem a configuração da Produção é recusado antes de ler o arquivo.
        with patch("backend.controllers.routes.production.parse_service_order_file") as parse:
            refused = self.request("/api/production/service-orders/import", role="member", method="POST",
                                   overrides={"QUERY_STRING": "unit=PPT"})
            self.assertEqual(refused["status"], 403)
            parse.assert_not_called()
        # Identificador gigante é 400, não erro interno.
        self.assertEqual(self.request("/api/production/operations/99999999999999999999999", role="admin",
                                      method="DELETE")["status"], 400)
        # JS/CSS com ?v= ficam em cache longo; sem versão, continuam sem cache.
        with patch("backend.controllers.auth.get_module_access") as modules, \
                patch("backend.controllers.auth.get_production_user_access") as production_access:
            versioned = self.request("/js/core/format.js", role="admin", overrides={"QUERY_STRING": "v=abc"})
            modules.assert_not_called()
            production_access.assert_not_called()
        self.assertEqual(versioned["status"], 200)
        self.assertEqual(versioned["headers"]["Cache-Control"], "public, max-age=31536000, immutable")
        self.assertEqual(self.request("/js/core/format.js", role="admin")["headers"]["Cache-Control"], "no-store")
        # Compressão gzip quando o navegador aceita.
        import gzip as gzip_module
        captured = {}
        body = b"".join(self.application({
            "REQUEST_METHOD": "GET", "PATH_INFO": "/js/core/format.js", "QUERY_STRING": "",
            "CONTENT_LENGTH": "0", "wsgi.input": io.BytesIO(b""), "wsgi.url_scheme": "https",
            "HTTP_HOST": "test.invalid", "REMOTE_ADDR": "127.0.0.1", "HTTP_COOKIE": self.cookies["admin"],
            "HTTP_ACCEPT_ENCODING": "gzip, br",
        }, lambda status, headers: captured.update(headers=dict(headers))))
        self.assertEqual(captured["headers"].get("Content-Encoding"), "gzip")
        self.assertIn(b"function escapeHtml", gzip_module.decompress(body))
        # HSTS apenas em HTTPS (os testes simulam https).
        self.assertIn("max-age=31536000", self.request("/login")["headers"].get("Strict-Transport-Security", ""))
        self.assertNotIn("Strict-Transport-Security",
                         self.request("/login", overrides={"wsgi.url_scheme": "http"})["headers"])

    def test_sector_base_purge_requires_its_own_permission(self):
        from backend.models.module_access import MODULES, normalize_module_access
        existing = self._restore_sector_base_after_test()
        self.db.save_sector_base_item("7001", "1", "FAZENDA A", self.admin["id"])
        self.db.save_sector_base_item("7002", "1", "FAZENDA B", self.admin["id"])
        # O membro edita o cadastro (acesso legado), mas não recebeu "Apagar base".
        self.assertEqual(self.request('/api/sector-base', role='member', method='DELETE', body={'confirm': 'APAGAR'})['status'], 403)
        blocked = self.request('/api/sector-base/import', role='member', method='POST',
                               overrides={'QUERY_STRING': 'replace=1'})
        self.assertEqual(blocked['status'], 403)
        self.assertNotIn('sector-base-purge', self.request('/setores', role='member')['body'])
        self.assertEqual(len(self.db.list_sector_base()), existing + 2)

        # Sem a edição do cadastro, a permissão de apagar é descartada.
        modules = {item['key']: {'view': True, 'edit': False} for item in MODULES}
        modules['sectors_purge'] = {'view': True, 'edit': False}
        self.assertFalse(normalize_module_access(modules)['sectors_purge']['view'])
        # Integrações antigas que não enviam a chave continuam aceitas (negada).
        legacy = {key: value for key, value in modules.items() if key != 'sectors_purge'}
        self.assertFalse(normalize_module_access(legacy)['sectors_purge']['view'])

        modules['sectors'] = {'view': True, 'edit': True}
        purger = self.db.create_user('Purger', 'Test-password-42', role='analyst', module_access=modules)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(purger['id'])}"
        self.assertIn('id="sector-base-purge"', self.request('/setores', cookie=cookie)['body'])
        missing = self.request('/api/sector-base', cookie=cookie, method='DELETE', body={})
        self.assertEqual(missing['status'], 400)
        self.assertIn('APAGAR', json.loads(missing['body'])['error'])
        self.assertEqual(len(self.db.list_sector_base()), existing + 2)
        done = self.request('/api/sector-base', cookie=cookie, method='DELETE', body={'confirm': 'apagar'})
        self.assertEqual(done['status'], 200, done['body'])
        self.assertEqual(json.loads(done['body'])['removed'], existing + 2)
        self.assertEqual(self.db.list_sector_base(), [])

    def test_sector_base_import_can_replace_the_whole_base(self):
        from backend.models.sectors import import_sector_base_items
        existing = self._restore_sector_base_after_test()
        self.db.save_sector_base_item("8001", "1", "MANUAL ANTIGO", self.admin["id"])
        self.db.save_sector_base_item("8002", "1", "OUTRO", self.admin["id"])
        merged = import_sector_base_items([{"sector": "8002", "section": "1", "description": "NOVO"}], self.admin["id"])
        self.assertEqual((merged["removed"], merged["replaced"]), (0, False))
        self.assertEqual(len(self.db.list_sector_base()), existing + 2)
        replaced = import_sector_base_items([{"sector": "9001", "section": "2", "description": "SÓ ESTE"}],
                                            self.admin["id"], replace=True)
        self.assertEqual((replaced["removed"], replaced["created"], replaced["replaced"]), (existing + 2, 1, True))
        self.assertEqual([item["sector"] for item in self.db.list_sector_base()], ["9001"])
        # Planilha inválida não apaga nada.
        with self.assertRaises(ValueError):
            import_sector_base_items([{"sector": "", "section": "", "description": ""}], self.admin["id"], replace=True)
        self.assertEqual([item["sector"] for item in self.db.list_sector_base()], ["9001"])

    def test_module_permissions_enforced_on_pages_and_direct_api_calls(self):
        from backend.models.module_access import MODULES
        permissions = {item['key']: {'view': False, 'edit': False} for item in MODULES}
        permissions['sacarose']['view'] = True
        response = self.request('/api/users', role='admin', method='POST', body={
            'name': 'OnlyReadSacarose', 'password': 'Test-password-42', 'role': 'analyst',
            'module_access': permissions,
            'production_access': {'enabled': False, 'permissions': {'fill': False}, 'units': []},
        })
        self.assertEqual(response['status'], 201, response['body'])
        login = self.request('/api/auth/login', method='POST', body={
            'name':'OnlyReadSacarose', 'password':'Test-password-42'
        })
        cookie = self.complete_password_change(login['headers']['Set-Cookie'].split(';', 1)[0])
        page = self.request('/sacarose', cookie=cookie)
        self.assertEqual(page['status'], 200)
        self.assertNotIn('id="settings-link"', page['body'])
        self.assertEqual(self.request('/', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/setores', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/retornos', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/ctt/equipamentos', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/emitir-posicao-global', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/sacarose', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/api/sacarose', cookie=cookie, method='POST')['status'], 403)
        self.assertEqual(self.request('/api/units', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/units/meta', cookie=cookie)['status'], 200)  # revisões sem dados de campo
        self.assertEqual(self.request('/api/sector-base', cookie=cookie)['status'], 200)  # base para leitura
        self.assertEqual(self.request('/api/sector-base', cookie=cookie, method='POST')['status'], 403)
        self.assertEqual(self.request('/api/return-analysis/layouts', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/units/PPT', cookie=cookie, method='PUT')['status'], 403)
        login = self.request('/api/auth/login', method='POST', body={
            'name':'OnlyReadSacarose', 'password':'Personal-pass-42'
        })
        self.assertEqual(json.loads(login['body'])['landing_page'], '/sacarose')

    def test_ctt_equipment_page_and_mutations_have_independent_access(self):
        from backend.models.module_access import MODULES

        self.assertEqual(self.request('/ctt/equipamentos')['status'], 302)
        self.assertEqual(self.request('/ctt/equipamentos', role='member')['status'], 200)
        self.assertEqual(self.request('/api/front-equipment', role='member', method='POST', body={'unit': 'PST', 'fleet': '43123'})['status'], 403)
        board = self.request('/', role='admin')['body']
        self.assertNotIn('id="front-equipment-modal"', board)
        self.assertIn('href="/ctt/equipamentos"', board)
        equipment_page = self.request('/ctt/equipamentos', role='admin')['body']
        self.assertIn('id="front-equipment-content"', equipment_page)
        self.assertIn('id="front-equipment-edit-modal"', equipment_page)
        self.assertIn('id="front-equipment-status-modal"', equipment_page)
        users_page = self.request('/usuarios', role='admin')['body']
        self.assertRegex(users_page, r'data-module-edit="equipment"\s*/>')
        self.assertNotRegex(users_page, r'data-module-edit="equipment"[^>]*checked')
        self.assertRegex(users_page, r'data-module-view="equipment_delete"\s*/>')

        permission = {spec['key']: {'view': False, 'edit': False} for spec in MODULES}
        for edit in (False, True):
            permission['equipment'] = {'view': True, 'edit': edit}
            name = f'FocalCTT{int(edit)}'
            response = self.request('/api/users', role='admin', method='POST', body={
                'name': name, 'password': 'Test-password-42', 'module_access': permission,
            })
            self.assertEqual(response['status'], 201, response['body'])
            user_id = json.loads(response['body'])['user']['id']
            login = self.request('/api/auth/login', method='POST', body={'name': name, 'password': 'Test-password-42'})
            cookie = self.complete_password_change(login['headers']['Set-Cookie'].split(';', 1)[0])
            self.assertEqual(self.request('/ctt/equipamentos', cookie=cookie)['status'], 200)
            self.assertEqual(self.request('/', cookie=cookie)['status'], 403)
            self.assertEqual(self.request('/api/front-equipment', cookie=cookie, overrides={'QUERY_STRING': 'unit=PST'})['status'], 200)
            response = self.request('/api/front-equipment', cookie=cookie, method='POST', body={'unit': 'PST', 'fleet': '43123'})
            self.assertEqual(response['status'], 201 if edit else 403, response['body'])
            response = self.request('/api/front-equipment/transfer', cookie=cookie, method='PUT', body={
                'unit': 'PST', 'fleet': '43123', 'expected_front_key': '', 'front': '',
            })
            self.assertEqual(response['status'], 200 if edit else 403, response['body'])
            response = self.request('/api/front-equipment/statuses', cookie=cookie, method='POST', body={
                'unit': 'PST', 'label': 'Em teste', 'group': 'waiting',
            })
            self.assertEqual(response['status'], 200 if edit else 403, response['body'])
            response = self.request('/api/front-equipment', cookie=cookie, method='DELETE',
                                    overrides={'QUERY_STRING': 'unit=PST&fleet=43123'})
            self.assertEqual(response['status'], 403)

        permission['equipment_delete'] = {'view': True, 'edit': False}
        access = self.request(f'/api/users/{user_id}/access', role='admin', method='PUT', body={'access': {
            'modules': permission, 'production': {'enabled': False, 'permissions': {}, 'units': []},
        }})
        self.assertEqual(access['status'], 200, access['body'])
        response = self.request('/api/front-equipment', cookie=cookie, method='DELETE',
                                overrides={'QUERY_STRING': 'unit=PST&fleet=43123'})
        self.assertEqual(response['status'], 200, response['body'])

    def test_modules_and_production_are_saved_atomically_and_reject_invalid_escalations(self):
        from backend.models.module_access import MODULES
        permissions = {item['key']: {'view': False, 'edit': False} for item in MODULES}
        target = self.db.create_user('AccessManagedAnalyst', 'Test-password-42')
        path = f"/api/users/{target['id']}/access"
        access = {'modules': permissions, 'production': {'enabled': True, 'permissions': {
            'fill': False, 'configure': False
        }, 'units': ['PPT']}}
        response = self.request(path, role='admin', method='PUT', body={'access': access})
        self.assertEqual(response['status'], 200, response['body'])
        self.assertFalse(json.loads(self.request(path, role='admin')['body'])['access']['modules']['dashboard']['view'])
        # Configuração de catálogo compartilhado não pode escapar para outras unidades.
        invalid = {'modules': {**permissions, 'dashboard': {'view': True, 'edit': True}},
                   'production': {'enabled': True, 'permissions': {'fill': True, 'configure': True},
                                  'units': ['PPT']}}
        self.assertEqual(self.request(path, role='admin', method='PUT', body={'access': invalid})['status'], 400)
        stored = json.loads(self.request(path, role='admin')['body'])['access']
        self.assertFalse(stored['modules']['dashboard']['view'])
        self.assertFalse(stored['production']['permissions']['configure'])
        self.assertEqual(self.request(path, role='member')['status'], 403)
        self.assertEqual(self.request(path, role='member', method='PUT', body={'access': access})['status'], 403)
        invalid_modules = {**permissions, 'dashboard': {'view': False, 'edit': True}}
        self.assertEqual(self.request(path, role='admin', method='PUT', body={
            'access': {'modules': invalid_modules, 'production': access['production']}
        })['status'], 400)
        access['production']['units'] = ['PPT','NRD','RBR','PST']
        access['production']['permissions']['configure'] = True
        response = self.request(path, role='admin', method='PUT', body={'access': access})
        self.assertEqual(response['status'], 200, response['body'])
        self.assertTrue(json.loads(response['body'])['access']['production']['permissions']['configure'])

    def test_production_pages_and_api_are_restricted_to_the_granted_area(self):
        from backend.models.module_access import MODULES

        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["fert"]["view"] = True
        access = {"enabled": True, "units": ["NRD", "RBR"], "permissions": {"fill": True, "summary": True}}
        analyst = self.db.create_user("FertScopeOnly", "Test-password-42", role="analyst", module_access=modules, production_access=access)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(analyst['id'])}"
        page = self.request('/producao/fertirrigacao', cookie=cookie)
        self.assertEqual(page['status'], 200, page['body'])
        html = page['body']
        self.assertRegex(html, r'id="production-link"[^>]*href="/producao/fertirrigacao"')
        self.assertNotIn('id="production-flyout"', html)
        self.assertIn('id="production-fert-fleet-modal"', html)
        self.assertIn('data-report-unit="NRD"', html)
        for unit in ('PPT', 'RBR', 'PST'):
            self.assertNotIn(f'data-report-unit="{unit}"', html)
        for path in ('/producao', '/producao/ordens-servico', '/producao/consultas', '/producao/cadastros'):
            self.assertNotIn(f'href="{path}"', html)
            self.assertEqual(self.request(path, cookie=cookie)['status'], 403)
        for panel in ('entries', 'orders', 'queries', 'catalog'):
            self.assertNotIn(f'id="production-{panel}-panel"', html)
        for resource in ('catalog', 'statuses', 'operations', 'queries', 'service-orders', 'my-items', 'daily-summary', 'sector-base'):
            self.assertEqual(self.request(f'/api/production/{resource}', cookie=cookie,
                                          overrides={'QUERY_STRING': 'unit=NRD&sector=42&summary=1'})['status'], 403, resource)
        self.assertEqual(self.request('/api/production/fert', cookie=cookie, overrides={'QUERY_STRING': 'unit=NRD&date=2026-10-16'})['status'], 200)
        self.assertEqual(self.request('/api/production/fert', cookie=cookie, overrides={'QUERY_STRING': 'unit=PPT&date=2026-10-16'})['status'], 403)
        self.assertEqual(self.request('/api/production/fert/equipment/1', cookie=cookie, method='PATCH', body={})['status'], 403)
        self.assertEqual(self.request('/emitir-posicao-global', cookie=cookie)['status'], 403)

        modules['fert']['view'] = False
        modules['production_queries']['view'] = True
        reply = self.request(f"/api/users/{analyst['id']}/access", role='admin', method='PUT',
                             body={'access': {'modules': modules, 'production': access}})
        self.assertEqual(reply['status'], 200, reply['body'])
        self.assertEqual(self.request('/producao/fertirrigacao', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/production/fert', cookie=cookie, overrides={'QUERY_STRING': 'unit=NRD'})['status'], 403)
        queries = self.request('/producao/consultas', cookie=cookie)
        self.assertEqual(queries['status'], 200)
        self.assertNotIn('id="production-fert-panel"', queries['body'])
        self.assertIn('href="/producao/consultas"', queries['body'])
        self.assertEqual(self.request('/api/production/queries', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/api/production/catalog', cookie=cookie, overrides={'QUERY_STRING': 'unit=NRD'})['status'], 403)

    def test_production_unit_permissions_are_enforced_by_http_routes(self):
        from backend.models.module_access import MODULES
        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["production_fronts"]["view"] = True
        created = self.db.create_user(
            "UnitMatrixAnalyst", "Test-password-42", role="analyst", base_unit="PPT",
            module_access=modules,
            production_access={"enabled": True, "unit_permissions": {
                "PPT": {"view": True, "fill": False, "summary": True},
                "NRD": {"view": True, "fill": True, "summary": False},
            }},
        )
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(created['id'])}"
        self.assertEqual(self.request('/emitir-posicao-global', cookie=cookie)['status'], 403)
        for unit, expected_fill in (("PPT", False), ("NRD", True)):
            response = self.request('/api/production/my-items', cookie=cookie, overrides={
                'QUERY_STRING': f'unit={unit}&date=2026-10-16'
            })
            self.assertEqual(response['status'], 200, response['body'])
            self.assertEqual(json.loads(response['body'])['permissions']['fill'], expected_fill)
        self.assertEqual(self.request('/api/production/my-items', cookie=cookie, overrides={
            'QUERY_STRING': 'unit=PST&date=2026-10-16'
        })['status'], 403)
        summary_path = '/api/production/daily-summary'
        update = {"unit_code": "PPT", "work_date": "2026-10-16", "changes": "Autorizado"}
        self.assertEqual(self.request(summary_path, cookie=cookie, method="PUT", body=update)['status'], 200)
        update['unit_code'] = 'NRD'
        self.assertEqual(self.request(summary_path, cookie=cookie, method="PUT", body=update)['status'], 403)
        update['unit_code'] = 'PST'
        self.assertEqual(self.request(summary_path, cookie=cookie, method="PUT", body=update)['status'], 403)

    def test_production_status_group_routes_create_and_rename_without_reclassifying_status(self):
        from backend.models.module_access import MODULES

        path = '/api/production/status-groups'
        statuses_path = '/api/production/statuses'
        payload = {"name": "Manobras de campo", "style_key": "waiting"}
        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["production_catalog"]["view"] = True
        viewer = self.db.create_user(
            "StatusCatalogViewer", "Test-password-42", role="analyst", base_unit="NRD", module_access=modules,
            production_access={"enabled": True, "units": ["NRD"]},
        )
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        self.assertEqual(self.request(path, cookie=cookie, method="POST", body=payload)["status"], 403)

        response = self.request(path, role='admin', method="POST", body=payload)
        self.assertEqual(response["status"], 201, response["body"])
        group = json.loads(response["body"])["group"]
        group_path = f'{path}/{group["id"]}'
        self.assertEqual(self.request(group_path, cookie=cookie, method="PUT", body=payload)["status"], 403)
        self.assertEqual(self.request(path, role='admin', method="POST", body=payload)["status"], 400)
        self.assertEqual(self.request(statuses_path, role='admin', method="POST",
                                      body={"name": "Em manobra", "group_id": 9999})["status"], 400)

        response = self.request(statuses_path, role='admin', method="POST",
                                body={"name": "Em manobra", "group_id": group["id"]})
        self.assertEqual(response["status"], 201, response["body"])
        status = json.loads(response["body"])["status"]
        self.assertEqual((status["group_id"], status["style_key"]), (group["id"], "waiting"))

        response = self.request(group_path, role='admin', method="PUT",
                                body={"name": "Manobras operacionais", "style_key": "active"})
        self.assertEqual(response["status"], 200, response["body"])
        self.assertEqual(json.loads(response["body"])["group"], {**group, "name": "Manobras operacionais"})
        self.request(f'{statuses_path}/{status["id"]}', role='admin', method="DELETE")
        data = json.loads(self.request(statuses_path, role='admin')["body"])
        self.assertIn({**group, "name": "Manobras operacionais"}, data["groups"])
        archived = next(item for item in data["archived_statuses"] if item["id"] == status["id"])
        self.assertEqual((archived["group_id"], archived["code"], archived["style_key"]),
                         (group["id"], status["code"], "waiting"))

    def test_global_emission_permissions_are_independent_and_unit_scoped(self):
        from datetime import datetime, timedelta
        from backend.models import production
        from backend.models.module_access import MODULES
        from backend.services.operational_shifts import FIELD_TIMEZONE

        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        for key in ("emission", "emission_production", "emission_production_rain"):
            modules[key]["view"] = True
        units = {"enabled": True, "units": ["NRD"], "permissions": {"view": True}}
        account = self.db.create_user("EmissaoIndependente", "Test-password-42", role="analyst",
                                      module_access=modules, production_access=units)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(account['id'])}"
        html = self.request('/emitir-posicao-global', cookie=cookie)['body']
        self.assertEqual(set(re.findall(r'id="(emit-global-[^"]+)"', html)),
                         {"emit-global-production", "emit-global-production-rain"})
        self.assertNotIn('id="ctt-link"', html)
        self.assertNotIn('id="production-link"', html)
        self.assertNotIn('id="reports-flyout"', html)
        sidebar = html.split('aria-label="Navegação principal"', 1)[1].split('</nav>', 1)[0]
        self.assertIn('<span>Relatório</span>', sidebar)
        self.assertNotIn('Emissão Global', sidebar)
        for path in ('/', '/ctt/chuva', '/producao', '/producao/chuva', '/api/units', '/api/sacarose',
                     '/api/field-rain/report', '/api/production-rain', '/api/production/my-items'):
            self.assertEqual(self.request(path, cookie=cookie)['status'], 403, path)

        today = datetime.now(FIELD_TIMEZONE).date()
        group = production.list_catalog(self.admin["id"])["groups"][0]
        front = production.save_service_front(self.admin["id"], {
            "group_id": group["id"], "name": "Frente na emissão", "units": ["NRD", "PPT"], "display_style": "front",
        })
        base = {"service_front_id": front["id"], "status": "EM ATIVIDADE"}
        for unit, day, sector in (("NRD", today - timedelta(days=1), "3001"), ("NRD", today, "3002"), ("PPT", today, "3003")):
            item = production.save_my_item(self.admin["id"], {**base, "unit_code": unit, "work_date": day.isoformat(), "sector": sector})
            self.addCleanup(production.remove_my_item, self.admin["id"], item["id"])
        emission = self.request('/api/production/emission', cookie=cookie,
                                overrides={'QUERY_STRING': 'unit=PPT&date=2026-01-01'})
        self.assertEqual(emission['status'], 200, emission['body'])
        reports = json.loads(emission['body'])['reports']
        self.assertEqual([report['code'] for report in reports], ['NRD'])
        self.assertEqual([item['entry']['sector'] for item in reports[0]['items']], ['3002'])
        self.assertNotIn('responsibility_team', reports[0]['items'][0])
        rain = self.request('/api/production-rain/report', cookie=cookie)
        self.assertEqual(rain['status'], 200, rain['body'])
        self.assertEqual([report['code'] for report in json.loads(rain['body'])['units']], ['NRD'])

        path = f"/api/users/{account['id']}/access"
        modules['emission_production']['view'] = False
        modules['emission_production_rain']['view'] = False
        modules['emission_field_rain']['view'] = True
        changed = self.request(path, role='admin', method='PUT', body={'access': {'modules': modules, 'production': units}})
        self.assertEqual(changed['status'], 200, changed['body'])
        html = self.request('/emitir-posicao-global', cookie=cookie)['body']
        self.assertEqual(re.findall(r'id="(emit-global-[^"]+)"', html), ['emit-global-rain'])
        self.assertEqual(self.request('/api/field-rain/report', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/api/production/emission', cookie=cookie)['status'], 403)
        modules['emission_position']['view'] = True
        modules['emission_sacarose']['view'] = True
        self.assertEqual(self.request(path, role='admin', method='PUT',
                                     body={'access': {'modules': modules, 'production': units}})['status'], 200)
        ctt_reports = ('/api/units', '/api/weighings/summary', '/api/sacarose', '/api/sector-base')
        for report_path in ctt_reports:
            self.assertEqual(self.request(report_path, cookie=cookie)['status'], 200, report_path)
        self.assertEqual(self.request('/sacarose', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/sacarose', cookie=cookie, method='POST')['status'], 403)
        modules['emission']['view'] = False
        self.assertEqual(self.request(path, role='admin', method='PUT',
                                     body={'access': {'modules': modules, 'production': units}})['status'], 200)
        self.assertEqual(self.request('/emitir-posicao-global', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/api/field-rain/report', cookie=cookie)['status'], 403)
        for report_path in ctt_reports:
            self.assertEqual(self.request(report_path, cookie=cookie)['status'], 403, report_path)

    def test_production_batch_and_shared_update_use_existing_item_and_enforce_unit_access(self):
        from backend.models import production
        group = production.list_catalog(self.admin["id"])["groups"][0]
        front = production.save_service_front(self.admin["id"], {"group_id": group["id"], "name": "MULTI HTTP",
            "units": ["NRD", "PPT"], "display_style": "operation"})
        actor = self.db.create_user("BatchAnalyst", "Test-password-42", role="analyst", base_unit="NRD",
            production_access={"enabled": True, "unit_permissions": {
                "NRD": {"view": True, "fill": True, "summary": False},
                "PPT": {"view": True, "fill": False, "summary": False}}})
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(actor['id'])}"
        base = {"unit_code": "NRD", "work_date": "2026-10-19", "service_front_id": front["id"]}
        original = production.save_my_item(self.admin["id"], {
            **base, "sector": "HTTP1", "status": "EM ATIVIDADE", "operation": "361",
            "observation": "Conferir acesso", "changes": "Próximo setor amanhã",
        })
        response = self.request('/api/production/my-items/batch', cookie=cookie, method='POST', body={**base, "sectors": [
            {"sector": "HTTP1", "status": "SOLO ÚMIDO / TESTE"}, {"sector": "HTTP2", "status": "EM ATIVIDADE"}]})
        self.assertEqual(response['status'], 201, response['body'])
        saved = json.loads(response['body'])['items']
        self.assertEqual(saved[0]['id'], original['id'])
        self.assertEqual(saved[0]['entry']['updated_by'], actor['id'])
        self.assertTrue(saved[0]['sector_group_id'])
        self.assertEqual(saved[0]['sector_group_id'], saved[1]['sector_group_id'])
        response = self.request(f"/api/production/my-items/{original['id']}", cookie=cookie, method='PUT',
            body={**base, "sector": "HTTP1", "status": "EM ATIVIDADE"})
        self.assertEqual(response['status'], 200, response['body'])
        self.assertEqual(json.loads(response['body'])['item']['sector_group_id'], saved[0]['sector_group_id'])
        self.assertEqual(len(production.list_my_items(self.admin['id'], 'NRD', '2026-10-19', scope='all')['items']), 2)
        current = production.list_my_items(actor['id'], 'NRD', '2026-10-20', scope='all')['items']
        quick_update = self.request(f"/api/production/my-items/{original['id']}", cookie=cookie, method='PUT', body={
            **base, 'work_date': '2026-10-20', 'removed_sector_ids': [],
            'expected_revisions': {str(item['id']): item['revision'] for item in current},
            'sectors': [{'id': item['id'], **{field: item['entry'][field] for field in ('sector', 'section', 'farm', 'status')}}
                        for item in current],
        })
        self.assertEqual(quick_update['status'], 200, quick_update['body'])
        updated = {item['id']: item for item in json.loads(quick_update['body'])['items']}
        self.assertEqual(set(updated), {item['id'] for item in current})
        for item in current:
            entry = updated[item['id']]['entry']
            self.assertEqual(entry['work_date'], '2026-10-20')
            for field in ('status', 'operation', 'observation', 'changes'):
                self.assertEqual(entry[field], item['entry'][field])
        self.assertEqual(updated[original['id']]['entry']['operation'], '361')
        self.assertEqual(updated[original['id']]['entry']['observation'], 'Conferir acesso')
        self.assertEqual(updated[original['id']]['entry']['changes'], 'Próximo setor amanhã')
        self.assertEqual(self.request('/api/production/my-items/batch', method='POST', body=base)['status'], 401)
        for unit in ('PPT', 'PST'):
            self.assertEqual(self.request('/api/production/my-items/batch', cookie=cookie, method='POST',
                body={**base, 'unit_code': unit, 'sectors': [{'sector': 'HTTP3', 'status': 'EM ATIVIDADE'}]})['status'], 403)
        invalid = self.request('/api/production/my-items/batch', cookie=cookie, method='POST', body={**base, 'sectors': []})
        self.assertEqual(invalid['status'], 400)
        self.assertEqual(self.request(f"/api/production/my-items/{original['id']}", cookie=cookie, method='DELETE')['status'], 200)
        remaining = production.list_my_items(self.admin['id'], 'NRD', '2026-10-19', scope='all')['items']
        self.assertEqual([item['entry']['sector'] for item in remaining], ['HTTP2'])
        blocked = production.save_my_item(self.admin['id'], {**base, 'unit_code': 'PPT', 'sector': 'HTTP1', 'status': 'EM ATIVIDADE'})
        self.assertEqual(self.request(f"/api/production/my-items/{blocked['id']}", cookie=cookie, method='DELETE')['status'], 403)

    def test_production_note_patch_preserves_other_fields_and_conflicting_edits(self):
        from backend.models import production
        admin = self.admin["id"]
        group = production.list_catalog(admin)["groups"][0]
        front = production.save_service_front(admin, {"group_id": group["id"], "name": "Anotações HTTP",
                                                      "units": ["NRD", "PPT"], "display_style": "front"})
        original = production.save_my_item(admin, {"unit_code": "NRD", "service_front_id": front["id"], "work_date": "2026-11-21",
            "sector": "6001", "status": "EM ATIVIDADE", "operation": "101", "observation": "Aguardar equipe", "changes": "Ir ao 6002"})
        item_id = original["id"]
        url = f"/api/production/my-items/{item_id}"
        data = {"unit_code": "NRD", "work_date": "2026-11-22", "field": "observation", "expected": "Aguardar equipe", "value": "Equipe chegou"}
        response = self.request(url, role="admin", method="PATCH", body=data)
        self.assertEqual(response["status"], 200, response["body"])
        conflict = self.request(url, role="admin", method="PATCH", body={**data, "value": "Texto desatualizado"})
        self.assertEqual(conflict["status"], 409, conflict["body"])
        other_unit = self.request(url, role="admin", method="PATCH", body={**data, "unit_code": "PPT"})
        self.assertEqual(other_unit["status"], 400, other_unit["body"])
        readonly = self.request(url, role="member", method="PATCH", body=data)
        self.assertEqual(readonly["status"], 403, readonly["body"])
        revisions = {str(item_id): original["revision"]}
        stale_sheet = self.request("/api/production/my-items/sheet", role="admin", method="POST", body={
            "unit_code": "NRD", "work_date": "2026-11-22", "expected_revisions": revisions,
            "rows": [{**original["entry"], "id": item_id, "service_front_id": front["id"],
                      "status": "PARADO / CRÍTICO"}],
        })
        self.assertEqual(stale_sheet["status"], 409, stale_sheet["body"])
        stale_remove = self.request(url, role="admin", method="DELETE", body={"expected_revisions": revisions})
        self.assertEqual(stale_remove["status"], 409, stale_remove["body"])

        def entry(date):
            items = production.list_my_items(admin, "NRD", date, scope="all")["items"]
            return next(item["entry"] for item in items if item["id"] == item_id)

        self.assertEqual(entry("2026-11-21"), original["entry"])
        latest = entry("2026-11-22")
        self.assertEqual([latest[key] for key in ("sector", "status", "operation", "observation", "changes")],
                         ["6001", "EM ATIVIDADE", "101", "Equipe chegou", "Ir ao 6002"])

    def test_production_responsibility_catalog_accepts_roles_and_day_off(self):
        from backend.models import production
        rules_path = "/api/production/catalog/responsibilities"
        roles_path = "/api/production/catalog/responsibility-roles"
        query = {"QUERY_STRING": "unit=NRD"}
        role = {"name": "Focal de turno HTTP", "role_type": "support"}
        self.assertEqual(self.request(roles_path, role="member", method="POST", body=role)["status"], 403)
        created = self.request(roles_path, role="admin", method="POST", body=role)
        self.assertEqual(created["status"], 201, created["body"])
        role_id = json.loads(created["body"])["id"]
        edited = self.request(f"{roles_path}/{role_id}", role="admin", method="PUT",
                              body={**role, "name": "Focal HTTP atualizado"})
        self.assertEqual(edited["status"], 200, edited["body"])
        group = production.list_catalog(self.admin["id"])["groups"][0]
        front = production.save_service_front(self.admin["id"], {"group_id": group["id"], "name": "Escala HTTP",
                                              "units": ["NRD"], "display_style": "front"})
        created_rule = self.request(rules_path, role="admin", method="POST", body={"unit_code": "NRD",
            "service_front_id": front["id"], "role_id": role_id, "shift": "B", "kind": "day_off", "work_date": "2026-11-22"})
        self.assertEqual(created_rule["status"], 201, created_rule["body"])
        catalog = self.request(rules_path, role="admin", overrides=query)
        self.assertEqual(catalog["status"], 200, catalog["body"])
        result = json.loads(catalog["body"])
        self.assertEqual(result["permissions"], {"edit_roles": True, "edit_schedules": True})
        rule = next(item for item in result["rules"] if item["id"] == json.loads(created_rule["body"])["id"])
        self.assertEqual((rule["role_name"], rule["kind"], rule["responsible_name"]), ("Focal HTTP atualizado", "day_off", ""))

    def test_ctt_report_independent_permissions_and_seven_access_sections(self):
        from backend.models.module_access import MODULES
        modules = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        modules["sacarose"] = {"view": True, "edit": False}
        modules["returns"] = {"view": True, "edit": False}
        analyst = self.db.create_user('CTTOnlyAnalyst', 'Strong-password-42', role='analyst', module_access=modules)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(analyst['id'])}"
        self.assertEqual(self.request('/sacarose', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/retornos', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/api/sacarose', cookie=cookie)['status'], 200)
        self.assertEqual(self.request('/api/units/sync', cookie=cookie, method='POST')['status'], 403)
        self.assertEqual(self.request('/api/users', cookie=cookie)['status'], 403)
        self.assertEqual(self.request('/emitir-posicao-global', cookie=cookie)['status'], 403)
        nav = self.request('/sacarose', cookie=cookie)['body']
        self.assertRegex(nav, r'id="ctt-link"[^>]*href="/sacarose"')
        self.assertRegex(nav, r'id="reports-link"[^>]*href="/retornos"')
        self.assertNotIn('href="/relatorios"', nav)
        self.assertNotIn('href="/" data-unit-context', nav)
        page = self.request('/usuarios', role='admin')['body']
        self.assertNotIn('data-module-view="reports"', page)
        for key in ('reports', 'ctt', 'production', 'emission', 'sectors', 'history', 'users'):
            self.assertEqual(page.count(f'data-permission-target="{key}"'), 2)
            self.assertEqual(page.count(f'data-permission-panel="{key}"'), 2)
        self.assertIn('data-user-step="identity"', page)
        self.assertIn('data-user-step="permissions"', page)
        self.assertIn('data-permission-picker', page)
        self.assertNotIn('user-access-accordion', page)
        self.assertEqual(page.count('data-module-view="emission"'), 2)
        self.assertEqual(page.count('data-module-view="users"'), 2)
        self.assertEqual(page.count('data-module-edit="users"'), 2)

    def test_removed_productivity_report_routes_return_not_found(self):
        for method, path in (('GET', '/relatorios'), ('POST', '/api/reports/excel/analyze')):
            with self.subTest(method=method, path=path):
                self.assertEqual(self.request(path, method=method, role='admin')['status'], 404)

    def test_delegated_users_are_limited_and_cannot_escalate(self):
        from backend.models.module_access import MODULES
        none = {spec["key"]: {"view": False, "edit": False} for spec in MODULES}
        delegate = dict(none)
        delegate['users'] = {"view": True, "edit": True}
        delegate['sacarose'] = {"view": True, "edit": False}
        manager = self.db.create_user('DelegatedManager', 'Strong-password-42', role='analyst', module_access=delegate)
        cookie = f"{config.SESSION_COOKIE}={self.db.create_session(manager['id'])}"
        observer = {**none, 'users': {"view": True, "edit": False}}
        viewer = self.db.create_user('ReadOnlyManager', 'Strong-password-42', role='analyst', module_access=observer)
        view_cookie = f"{config.SESSION_COOKIE}={self.db.create_session(viewer['id'])}"
        self.assertEqual(self.request('/usuarios', cookie=view_cookie)['status'], 200)
        self.assertEqual(self.request('/api/users', cookie=view_cookie)['status'], 200)
        viewer_page = self.request('/usuarios', cookie=view_cookie)['body']
        self.assertNotIn('id="open-user-create"', viewer_page)
        self.assertEqual(self.request(f"/api/users/{manager['id']}/access", cookie=view_cookie)['status'], 200)
        self.assertEqual(self.request(f"/api/users/{manager['id']}/access", cookie=view_cookie, method='PUT',
            body={'access': {'modules': observer, 'production': {'enabled': False}}})['status'], 403)
        self.assertEqual(self.request('/api/users', cookie=view_cookie, method='POST', body={})['status'], 403)
        self.assertEqual(self.request('/api/users', cookie=cookie)['status'], 200)
        permitted = {'name': 'NewDelegate', 'password': 'Strong-password-42', 'role': 'analyst',
                     'module_access': delegate, 'production_access': {'enabled': False}}
        self.assertEqual(self.request('/api/users', cookie=cookie, method='POST', body=permitted)['status'], 201)
        forbidden = {**permitted, 'name': 'AttemptEscalation',
                     'module_access': {**delegate, 'dashboard': {'view': True, 'edit': True}}}
        self.assertEqual(self.request('/api/users', cookie=cookie, method='POST', body=forbidden)['status'], 403)
        self.assertEqual(self.request('/api/users', cookie=cookie, method='POST', body={**permitted, 'name': 'NoProduction',
            'production_access': {'enabled': True, 'units': ['PPT'], 'permissions': {'view': True, 'fill': True}}})['status'], 403)
        self.assertEqual(self.request(f"/api/users/{self.admin['id']}/access", cookie=cookie)['status'], 400)
        self.assertEqual(self.request(f"/api/users/{manager['id']}/access", cookie=cookie, method='PUT',
            body={'access': {'modules': delegate, 'production': {'enabled': False}}})['status'], 403)
        sub = next(item for item in self.db.list_users(self.admin['id']) if item['name'] == 'NewDelegate')
        # Gestores delegados podem editar subordinados dentro do próprio escopo.
        self.assertEqual(self.request(f"/api/users/{sub['id']}/password", cookie=cookie, method='PUT',
            body={'password': 'Different-strong-42'})['status'], 200)
        # Nunca podem excluir contas com autorizações superiores.
        self.assertEqual(self.request(f"/api/users/{self.member['id']}", cookie=cookie, method='DELETE')['status'], 403)
        self.assertEqual(self.request(f"/api/users/{self.member['id']}/active", cookie=cookie, method='PUT',
            body={'is_active': False})['status'], 403)
        self.assertEqual(self.request(f"/api/users/{sub['id']}", cookie=cookie, method='DELETE')['status'], 200)
        self.assertEqual(self.request('/usuarios/cadastro', cookie=cookie)['status'], 302)
        # O endpoint legado deve respeitar as mesmas regras que o endpoint unificado.
        target = self.db.create_user('DelegateTarget', 'Strong-password-42')
        self.assertEqual(self.request(f"/api/users/{target['id']}/production-access", cookie=cookie, method='PUT',
            body={'access': {'enabled': True, 'units': ['PPT'], 'permissions': {'view': True}}})['status'], 403)

    def test_user_permission_controls_are_not_duplicated(self):
        page = self.request('/usuarios', role='admin')
        self.assertEqual(page['status'], 200)
        parser = PageParser()
        parser.feed(page['body'])
        self.assertEqual(len(parser.ids), len(set(parser.ids)))
        self.assertIn('data-module-view="dashboard"', page['body'])
        self.assertIn('data-production-access-configure', page['body'])
        self.assertNotIn('Unidades liberadas', page['body'])
        self.assertEqual(page['body'].count('data-production-unit-row="PPT"'), 2)
        self.assertEqual(page['body'].count('data-module-view="emission"'), 2)
        self.assertEqual(page['body'].count('data-module-view="dashboard"'), 2)  # cadastro e gestão


if __name__ == "__main__":
    unittest.main()
