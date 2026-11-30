"""Leitura do Excel do SELECT de equipamentos das frentes do CTT.

Uma linha por equipamento (ou por B.O. aberto: vale o mais recente). Cabeçalhos comparados sem
acento/maiúsculas/pontuação e em qualquer ordem. Obrigatórias: unidade (``INSTANCIA``: 201 PPT,
204 NRD, 402 RBR, 401 PST, ou a sigla) e frota (``CD_EQUIPTO``/``FROTA``). Opcionais: tipo,
frente (``CD_FREN_TRAN``), situação e o B.O. da manutenção (número, descrição, abertura e
previsão). Sem situação e com B.O., o equipamento fica "MANUTENÇÃO".
"""
from __future__ import annotations

from .front_identifiers import normalize_label
from .operational_shifts import unit_timezone
from .sector_base_import import MAX_SHARED_STRINGS, MAX_XLSX_COLUMNS, XLSX_LIMITS
from .weighing_import import INSTANCE_UNITS, _cell, _timestamp
from .xlsx_reader import (
    corrupt_file_guard,
    open_archive,
    plain_cell_value,
    read_sheet_rows,
    shared_strings,
    validate_archive,
    workbook_sheets,
)

MAX_EQUIPMENT_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_EQUIPMENT_ROWS = 20_000

HEADER_ALIASES = {
    "instance": {"instancia", "instancia origem", "unidade", "cd unidade", "empresa"},
    "fleet": {"frota", "cd equipto", "cd equipamento", "equipamento", "no frota", "nr frota", "cd frota"},
    "kind": {"tipo", "tipo equipamento", "de tipo", "de tipo equipto", "cd tp recurso", "classe", "de classe",
             "categoria", "de modelo", "modelo"},
    "front": {"frente", "cd fren tran", "cd frente", "frente servico", "cd fren"},
    "status": {"situacao", "status", "de situacao", "situacao equipamento", "fg situacao"},
    "bo_number": {"bo", "b o", "no bo", "nr bo", "numero bo", "cd bo", "no os", "nr os", "os", "ordem servico",
                  "no ordem servico", "no ocorrencia"},
    "bo_description": {"descricao bo", "de bo", "motivo", "descricao", "de ocorrencia", "ocorrencia", "observacao",
                       "de defeito", "defeito", "de motivo"},
    "bo_opened_at": {"dt abertura", "data abertura", "dt bo", "hr abertura", "dt abertura bo", "dt ocorrencia",
                     "dt entrada oficina", "dt inicio"},
    "bo_forecast_at": {"dt previsao", "previsao", "dt previsao liberacao", "previsao liberacao", "dt prev liberacao",
                       "dt previsao termino"},
}
REQUIRED = ("instance", "fleet")
UNIT_CODES = {"PPT", "NRD", "RBR", "PST"}


def _find_header(rows):
    for index, row in enumerate(rows[:30]):
        labels = [normalize_label(value) for value in row]
        mapping = {}
        for key, aliases in HEADER_ALIASES.items():
            for column, label in enumerate(labels):
                if label in aliases and column not in mapping.values():
                    mapping[key] = column
                    break
        if all(field in mapping for field in REQUIRED):
            return index, mapping
    return None, None


def _unit(value: str) -> str | None:
    text = str(value or "").strip().upper()
    if text.replace(".", "", 1).isdigit():
        text = str(int(float(text)))
    return INSTANCE_UNITS.get(text) or (text if text in UNIT_CODES else None)


def parse_equipment_rows(rows) -> dict | None:
    header, mapping = _find_header(rows)
    if header is None:
        return None
    records, ignored = [], {}
    for line, row in enumerate(rows[header + 1:], start=header + 2):
        values = {field: _cell(row, mapping.get(field)) for field in HEADER_ALIASES}
        if not any(values.values()):
            continue
        unit = _unit(values["instance"])
        if not unit:
            code = values["instance"][:20] or "(vazia)"
            ignored[code] = ignored.get(code, 0) + 1
            continue
        tz = unit_timezone(unit)
        records.append({
            "line": line, "unit_code": unit, "fleet": values["fleet"], "kind": values["kind"],
            "front": values["front"], "status": values["status"],
            "bo_number": values["bo_number"], "bo_description": values["bo_description"],
            "bo_opened_at": _timestamp(values["bo_opened_at"], tz),
            "bo_forecast_at": _timestamp(values["bo_forecast_at"], tz),
        })
    return {"records": records, "ignored_instances": ignored,
            "columns": sorted(field for field in mapping if field not in REQUIRED)}


def parse_equipment_file(file_bytes: bytes, filename: str = "equipamentos.xlsx") -> dict:
    if not file_bytes:
        raise ValueError("Selecione o arquivo de equipamentos.")
    if len(file_bytes) > MAX_EQUIPMENT_UPLOAD_BYTES:
        raise ValueError("O arquivo excede o limite de 10 MB.")
    if not str(filename or "").lower().endswith((".xlsx", ".xlsm")):
        raise ValueError("Envie os equipamentos em Excel (XLSX ou XLSM).")
    archive = open_archive(file_bytes, "O arquivo enviado não é uma planilha Excel válida.")
    with archive:
        with corrupt_file_guard():
            validate_archive(archive, XLSX_LIMITS)
            shared = shared_strings(archive, MAX_SHARED_STRINGS)
            sheets = workbook_sheets(archive)
        for sheet_name, sheet_path in sheets:
            if sheet_path not in archive.namelist():
                continue
            with corrupt_file_guard():
                rows = [values for values, _ in read_sheet_rows(
                    archive, sheet_path, lambda cell: plain_cell_value(cell, shared),
                    max_rows=MAX_EQUIPMENT_ROWS, max_columns=MAX_XLSX_COLUMNS, keep_empty_rows=False)]
            parsed = parse_equipment_rows(rows)
            if parsed is not None:
                if not parsed["records"]:
                    raise ValueError("Nenhum equipamento das unidades PPT, NRD, RBR ou PST foi encontrado no arquivo.")
                return {**parsed, "sheet": sheet_name}
    raise ValueError("Não encontrei uma aba com as colunas obrigatórias: INSTANCIA e CD_EQUIPTO (ou FROTA).")
