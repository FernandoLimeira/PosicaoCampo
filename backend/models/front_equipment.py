"""Equipamentos das frentes do CTT (colheita): cadastro na tela e/ou Excel do SELECT.

Duas origens (``source``): ``cadastro`` (incluído na tela) e ``select`` (Excel do SELECT do
sistema de origem, como a pesagem). Cada importação substitui os equipamentos de SELECT das
unidades que vieram no arquivo; o cadastro da tela fica e, se a frota vier no SELECT, passa a
valer o SELECT para ela. Por equipamento: frota, tipo, frente, situação e, em manutenção, o
B.O. (número, descrição, abertura e previsão).

A frente é guardada pela chave da posição de campo (``validated_position_front_key``):
"13", "FT 13" e "013" são a mesma frente. Equipamento sem frente fica como reserva da unidade.
A situação na tela pode ser trocada com um clique; a próxima importação traz a do sistema.
"""
from __future__ import annotations

import json
import time
from typing import Any

from .module_access import module_access_from_conn
from .storage import connection
from ..services.front_identifiers import natural_key, normalize_label, validated_position_front_key

UNIT_CODES = ("PPT", "NRD", "RBR", "PST")
# Ordem dos tipos na tela; tipos que o SELECT trouxer fora desta lista aparecem depois, como vieram.
EQUIPMENT_KINDS = ("COLHEDORA", "TRATOR TRANSBORDO", "CAMINHÃO", "APOIO", "OUTRO")
# Situações da tela e o grupo (cor); situação do SELECT fora da lista ganha o grupo pelo texto.
EQUIPMENT_STATUSES = {
    "EM ATIVIDADE": "active",
    "AGUARDANDO": "waiting",
    "MANUTENÇÃO": "maintenance",
    "PARADO": "stopped",
}
DEFAULT_STATUS = "EM ATIVIDADE"
MAINTENANCE_STATUS = "MANUTENÇÃO"
MAX_EQUIPMENT = 8000
MAX_TEXT = {"fleet": 20, "kind": 30, "status": 30, "bo_number": 30, "bo_description": 300}

_KIND_ALIASES = {
    "colhedora": "COLHEDORA", "colhedeira": "COLHEDORA", "cd": "COLHEDORA", "col": "COLHEDORA",
    "trator transbordo": "TRATOR TRANSBORDO", "transbordo": "TRATOR TRANSBORDO", "trator": "TRATOR TRANSBORDO",
    "tt": "TRATOR TRANSBORDO", "tb": "TRATOR TRANSBORDO",
    "caminhao": "CAMINHÃO", "cm": "CAMINHÃO", "cv": "CAMINHÃO", "caminhao cv": "CAMINHÃO",
    "apoio": "APOIO", "outro": "OUTRO", "outros": "OUTRO",
}
_STATUS_ALIASES = {
    "em atividade": "EM ATIVIDADE", "ativo": "EM ATIVIDADE", "atividade": "EM ATIVIDADE", "operando": "EM ATIVIDADE",
    "trabalhando": "EM ATIVIDADE",
    "aguardando": "AGUARDANDO", "disponivel": "AGUARDANDO", "reserva": "AGUARDANDO",
    "manutencao": "MANUTENÇÃO", "em manutencao": "MANUTENÇÃO", "oficina": "MANUTENÇÃO", "quebrado": "MANUTENÇÃO",
    "parado": "PARADO", "parada": "PARADO",
}


def initialize_front_equipment(conn) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS main.field_front_equipment (
            unit_code TEXT NOT NULL,
            fleet TEXT NOT NULL COLLATE NOCASE,
            kind TEXT NOT NULL,
            front_key TEXT NOT NULL DEFAULT '',
            front_label TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'EM ATIVIDADE',
            bo_number TEXT NOT NULL DEFAULT '',
            bo_description TEXT NOT NULL DEFAULT '',
            bo_opened_at INTEGER,
            bo_forecast_at INTEGER,
            source TEXT NOT NULL DEFAULT 'select',
            updated_by INTEGER,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (unit_code, fleet)
        )""")
    conn.execute("""CREATE INDEX IF NOT EXISTS main.ix_field_front_equipment_front
                    ON field_front_equipment(unit_code, front_key)""")


def _unit(value: Any) -> str:
    code = str(value or "").strip().upper()
    if code not in UNIT_CODES:
        raise ValueError("Unidade inválida.")
    return code


def _text(value: Any, field: str) -> str:
    text = str(value or "").strip()
    if text.endswith(".0") and text[:-2].isdigit():
        text = text[:-2]
    text = " ".join(text.split())
    if any(ord(char) < 32 for char in text):
        raise ValueError("Texto com caracteres inválidos.")
    return text[:MAX_TEXT[field]]


def _fleet(value: Any) -> str:
    text = _text(value, "fleet").upper()
    if not text:
        raise ValueError("Informe a frota do equipamento.")
    if any(not (char.isalnum() or char in "-./ ") for char in text):
        raise ValueError(f"Frota inválida: {text}.")
    return text


def equipment_kind(value: Any) -> str:
    text = _text(value, "kind").upper()
    if not text:
        return "OUTRO"
    return text if text in EQUIPMENT_KINDS else _KIND_ALIASES.get(normalize_label(text), text)


def equipment_status(value: Any, *, bo_number: str = "") -> str:
    text = _text(value, "status").upper()
    if not text:
        return MAINTENANCE_STATUS if bo_number else DEFAULT_STATUS
    return text if text in EQUIPMENT_STATUSES else _STATUS_ALIASES.get(normalize_label(text), text)


def status_group(status: str) -> str:
    if status in EQUIPMENT_STATUSES:
        return EQUIPMENT_STATUSES[status]
    key = normalize_label(status)
    if "manut" in key or "oficina" in key or "quebr" in key:
        return "maintenance"
    if "parad" in key:
        return "stopped"
    if "aguard" in key or "reserva" in key or "dispon" in key:
        return "waiting"
    return "active"


def _front(value: Any) -> tuple[str, str]:
    """(chave, rótulo) da frente; vazio = reserva da unidade."""
    label = str(value or "").strip()
    if label.endswith(".0") and label[:-2].isdigit():
        label = label[:-2]
    upper = label.upper()
    for prefix in ("FRENTE", "FRT", "FT", "F"):
        rest = upper[len(prefix):].strip(" .:-#")
        if upper.startswith(prefix) and rest and rest[0].isdigit():
            label = label[len(prefix):].strip(" .:-#")
            break
    if not label or label in {"0", "-"}:
        return "", ""
    try:
        key = validated_position_front_key(label)
    except ValueError as exc:
        raise ValueError(f"Frente inválida: {str(value)[:20]}.") from exc
    return key, str(int(label)) if label.isdecimal() else label


def _authorize(conn, actor: dict, action: str) -> None:
    user = conn.execute("SELECT role,is_active FROM auth.users WHERE id=?", (actor["id"],)).fetchone()
    if not user or not user["is_active"] or not module_access_from_conn(
            conn, int(actor["id"]), role=user["role"])["dashboard"][action]:
        raise PermissionError("Sem permissão para alterar os equipamentos das frentes.")


def _position_fronts(conn, unit: str) -> dict[str, str]:
    """Frentes da posição oficial da unidade: chave -> rótulo."""
    row = conn.execute("SELECT data_json FROM units WHERE code=?", (unit,)).fetchone()
    try:
        rows = json.loads(row["data_json"] if row else "{}").get("rows") or []
    except (TypeError, ValueError, AttributeError):
        rows = []
    fronts = {}
    for item in rows:
        if isinstance(item, list) and item and str(item[0] or "").strip():
            try:
                fronts[validated_position_front_key(str(item[0]).strip())] = str(item[0]).strip()
            except ValueError:
                continue
    return fronts


def _item(row, fronts: dict[str, str]) -> dict[str, Any]:
    group = status_group(row["status"])
    in_maintenance = group == "maintenance" or bool(row["bo_number"])
    return {
        "fleet": row["fleet"], "kind": row["kind"], "status": row["status"], "group": group,
        "front": fronts.get(row["front_key"], row["front_label"]), "front_key": row["front_key"],
        # Frente que não está na posição de campo de hoje (ex.: desmobilizada).
        "front_in_position": not row["front_key"] or row["front_key"] in fronts,
        "bo": {"number": row["bo_number"], "description": row["bo_description"],
               "opened_at": row["bo_opened_at"], "forecast_at": row["bo_forecast_at"]} if in_maintenance and (
            row["bo_number"] or row["bo_description"]) else None,
        "source": row["source"],
        "updated_at": row["updated_at"], "updated_by": row["updated_by_name"] or "-",
    }


def _list(conn, unit: str) -> list[dict[str, Any]]:
    fronts = _position_fronts(conn, unit)
    rows = conn.execute(
        """SELECT e.*, u.name AS updated_by_name FROM field_front_equipment e
           LEFT JOIN auth.users u ON u.id=e.updated_by WHERE e.unit_code=?""", (unit,)).fetchall()
    kinds = {kind: index for index, kind in enumerate(EQUIPMENT_KINDS)}
    items = [_item(row, fronts) for row in rows]
    items.sort(key=lambda item: (not item["front_key"], natural_key(item["front"] or ""),
                                 kinds.get(item["kind"], 50), item["kind"], natural_key(item["fleet"])))
    return items


def options() -> dict[str, Any]:
    return {"kinds": list(EQUIPMENT_KINDS),
            "statuses": [{"label": label, "group": group} for label, group in EQUIPMENT_STATUSES.items()]}


def list_front_equipment(unit: Any) -> dict[str, Any]:
    code = _unit(unit)
    with connection() as conn:
        last = conn.execute(
            """SELECT e.updated_at, u.name FROM field_front_equipment e LEFT JOIN auth.users u ON u.id=e.updated_by
               WHERE e.unit_code=? AND e.source='select' ORDER BY e.updated_at DESC LIMIT 1""", (code,)).fetchone()
        return {"unit": code, "equipment": _list(conn, code), **options(),
                "last_import": {"at": last[0], "by": last[1] or "-"} if last else None}


def set_front_equipment_status(actor: dict, payload: Any) -> dict[str, Any]:
    """Troca só a situação (clique na tela). Saindo da manutenção, o B.O. deixa de aparecer."""
    if not isinstance(payload, dict):
        raise ValueError("Dados do equipamento inválidos.")
    code = _unit(payload.get("unit"))
    fleet = _fleet(payload.get("fleet"))
    status = equipment_status(payload.get("status"))
    if status not in EQUIPMENT_STATUSES:
        raise ValueError("Situação inválida.")
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize(conn, actor, "edit")
        if not conn.execute(
                """UPDATE field_front_equipment SET status=?, updated_by=?, updated_at=?,
                       bo_number=CASE WHEN ?='maintenance' THEN bo_number ELSE '' END,
                       bo_description=CASE WHEN ?='maintenance' THEN bo_description ELSE '' END
                   WHERE unit_code=? AND fleet=?""",
                (status, actor["id"], int(time.time()), EQUIPMENT_STATUSES[status], EQUIPMENT_STATUSES[status],
                 code, fleet)).rowcount:
            raise ValueError("Equipamento não encontrado. Atualize a lista.")
        return {"unit": code, "equipment": _list(conn, code)}


def import_front_equipment(actor: dict, records: Any, *, filename: str = "") -> dict[str, Any]:
    """Excel do SELECT: substitui os equipamentos de cada unidade que veio no arquivo."""
    if not isinstance(records, list) or not records:
        raise ValueError("Nenhum equipamento encontrado na planilha.")
    if len(records) > MAX_EQUIPMENT:
        raise ValueError(f"A planilha excede o limite de {MAX_EQUIPMENT} equipamentos.")
    prepared: dict[str, dict[str, tuple]] = {}
    for record in records:
        line = record.get("line", "?")
        try:
            code = _unit(record.get("unit_code"))
            fleet = _fleet(record.get("fleet"))
            bo_number = _text(record.get("bo_number"), "bo_number")
            front_key, front_label = _front(record.get("front"))
            row = (fleet, equipment_kind(record.get("kind")), front_key, front_label,
                   equipment_status(record.get("status"), bo_number=bo_number), bo_number,
                   _text(record.get("bo_description"), "bo_description"),
                   record.get("bo_opened_at"), record.get("bo_forecast_at"))
        except ValueError as exc:
            raise ValueError(f"Linha {line}: {exc}") from exc
        # Frota repetida (ex.: um B.O. por linha): vale a linha com B.O. mais recente.
        units = prepared.setdefault(code, {})
        previous = units.get(fleet.casefold())
        if previous is None or (row[5] and (not previous[5] or (row[7] or 0) >= (previous[7] or 0))):
            units[fleet.casefold()] = row
    now = int(time.time())
    by_unit = {}
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize(conn, actor, "edit")
        outside: dict[str, list[str]] = {}
        for code, rows in prepared.items():
            # Só o que veio de SELECT sai; o cadastro da tela fica (e é atualizado se a frota vier).
            removed = conn.execute("DELETE FROM field_front_equipment WHERE unit_code=? AND source='select'",
                                   (code,)).rowcount
            conn.executemany(
                """INSERT INTO field_front_equipment(unit_code,fleet,kind,front_key,front_label,status,bo_number,
                       bo_description,bo_opened_at,bo_forecast_at,source,updated_by,updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,'select',?,?)
                   ON CONFLICT(unit_code, fleet) DO UPDATE SET kind=excluded.kind, front_key=excluded.front_key,
                       front_label=excluded.front_label, status=excluded.status, bo_number=excluded.bo_number,
                       bo_description=excluded.bo_description, bo_opened_at=excluded.bo_opened_at,
                       bo_forecast_at=excluded.bo_forecast_at, source='select',
                       updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                [(code, *row, actor["id"], now) for row in rows.values()])
            items = _list(conn, code)
            by_unit[code] = {"equipment": len(rows), "previous": removed,
                             "maintenance": sum(1 for item in items if item["group"] == "maintenance")}
            outside[code] = sorted({item["front"] for item in items if not item["front_in_position"]}, key=natural_key)
    return {"units": by_unit, "outside_position": {code: fronts for code, fronts in outside.items() if fronts},
            "filename": str(filename or "")[:200]}


def _timestamp_or_none(value: Any) -> int | None:
    if value in (None, ""):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Data do B.O. inválida.") from exc
    if not 946684800 <= number <= 4102444800:
        raise ValueError("Data do B.O. inválida.")
    return number


def save_front_equipment(actor: dict, payload: Any) -> dict[str, Any]:
    """Cadastro na tela: inclui (sem ``original_fleet``) ou altera um equipamento. O B.O. só é
    guardado com a situação em manutenção."""
    if not isinstance(payload, dict):
        raise ValueError("Dados do equipamento inválidos.")
    code = _unit(payload.get("unit"))
    fleet = _fleet(payload.get("fleet"))
    original = _fleet(payload["original_fleet"]) if payload.get("original_fleet") else None
    kind = equipment_kind(payload.get("kind"))
    status = equipment_status(payload.get("status"))
    if status not in EQUIPMENT_STATUSES:
        raise ValueError("Situação inválida.")
    front_key, front_label = _front(payload.get("front"))
    maintenance = EQUIPMENT_STATUSES[status] == "maintenance"
    bo_number = _text(payload.get("bo_number"), "bo_number") if maintenance else ""
    bo_description = _text(payload.get("bo_description"), "bo_description") if maintenance else ""
    bo_opened_at = _timestamp_or_none(payload.get("bo_opened_at")) if maintenance else None
    bo_forecast_at = _timestamp_or_none(payload.get("bo_forecast_at")) if maintenance else None
    now = int(time.time())
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize(conn, actor, "edit")
        taken = conn.execute("SELECT 1 FROM field_front_equipment WHERE unit_code=? AND fleet=?",
                             (code, fleet)).fetchone()
        source = "cadastro"
        if original is None:
            if taken:
                raise ValueError(f"A frota {fleet} já está cadastrada na {code}.")
            if conn.execute("SELECT COUNT(*) FROM field_front_equipment WHERE unit_code=?",
                            (code,)).fetchone()[0] >= MAX_EQUIPMENT:
                raise ValueError("Limite de equipamentos da unidade atingido.")
        else:
            current = conn.execute("SELECT source FROM field_front_equipment WHERE unit_code=? AND fleet=?",
                                   (code, original)).fetchone()
            if not current:
                raise ValueError("Equipamento não encontrado. Atualize a lista.")
            if original.casefold() != fleet.casefold():
                if taken:
                    raise ValueError(f"A frota {fleet} já está cadastrada na {code}.")
                conn.execute("DELETE FROM field_front_equipment WHERE unit_code=? AND fleet=?", (code, original))
            # Equipamento do SELECT editado na tela continua do SELECT: a próxima importação manda.
            source = current["source"]
        conn.execute(
            """INSERT INTO field_front_equipment(unit_code,fleet,kind,front_key,front_label,status,bo_number,
                   bo_description,bo_opened_at,bo_forecast_at,source,updated_by,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(unit_code, fleet) DO UPDATE SET kind=excluded.kind, front_key=excluded.front_key,
                   front_label=excluded.front_label, status=excluded.status, bo_number=excluded.bo_number,
                   bo_description=excluded.bo_description, bo_opened_at=excluded.bo_opened_at,
                   bo_forecast_at=excluded.bo_forecast_at, updated_by=excluded.updated_by,
                   updated_at=excluded.updated_at""",
            (code, fleet, kind, front_key, front_label, status, bo_number, bo_description, bo_opened_at,
             bo_forecast_at, source, actor["id"], now))
        return {"unit": code, "fleet": fleet, "equipment": _list(conn, code)}


def delete_front_equipment(actor: dict, unit: Any, fleet: Any) -> dict[str, Any]:
    code = _unit(unit)
    value = _fleet(fleet)
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize(conn, actor, "edit")
        if not conn.execute("DELETE FROM field_front_equipment WHERE unit_code=? AND fleet=?", (code, value)).rowcount:
            raise ValueError("Equipamento não encontrado. Atualize a lista.")
        return {"unit": code, "equipment": _list(conn, code)}
