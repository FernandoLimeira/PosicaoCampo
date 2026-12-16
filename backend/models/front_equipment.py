"""Equipamentos das frentes do CTT (colheita): cadastro na tela + O.S. de manutenção do SELECT.

- Cadastro (tela): frota, tipo, frente, implemento acoplado e situação. A frota é única na
  unidade. A frente é guardada pela chave da posição de campo (``validated_position_front_key``):
  "13", "FT 13" e "013" são a mesma frente; sem frente = reserva da unidade.
- O.S. de manutenção (Excel do SELECT de abertura de O.S.): tabela própria
  (``field_equipment_orders``). Cada importação substitui as O.S. das unidades que vieram no
  arquivo; o cadastro não muda. Equipamento com O.S. aberta aparece em manutenção com a O.S.
  (número, descrição, abertura e previsão); quando a O.S. sai do SELECT, volta à situação do
  cadastro. O.S. de frota não cadastrada aparece à parte, para cadastrar.
- Sem O.S. no SELECT, a manutenção também pode ser informada na tela (situação Manutenção e os
  dados da O.S. no cadastro).
"""
from __future__ import annotations

import json
import time
from collections import Counter
from typing import Any

from .module_access import module_access_from_conn
from .storage import FIELD_EQUIPMENT_STATUSES_SQL, connection
from ..services.front_identifiers import natural_key, normalize_label, validated_position_front_key
from ..services.pagination import PageRequest

UNIT_CODES = ("PPT", "NRD", "RBR", "PST")
EQUIPMENT_KINDS = ("COLHEDORA", "TRATOR TRANSBORDO", "CAMINHÃO", "APOIO", "OUTRO")
KIND_BY_FLEET_PREFIX = {"43": "COLHEDORA", "42": "TRATOR TRANSBORDO", "41": "CAMINHÃO"}
EQUIPMENT_STATUSES = {
    "EM ATIVIDADE": "active",
    "AGUARDANDO": "waiting",
    "MANUTENÇÃO": "maintenance",
    "PARADO": "stopped",
}
DEFAULT_STATUS = "EM ATIVIDADE"
MAINTENANCE_STATUS = "MANUTENÇÃO"
MAX_EQUIPMENT = 8000
MAX_ORDERS = 20000
MAX_TEXT = {"fleet": 20, "kind": 30, "status": 30, "implement": 40, "bo_number": 30, "bo_description": 300}

_KIND_ALIASES = {
    "colhedora": "COLHEDORA", "colhedeira": "COLHEDORA", "cd": "COLHEDORA", "col": "COLHEDORA",
    "trator transbordo": "TRATOR TRANSBORDO", "transbordo": "TRATOR TRANSBORDO", "trator": "TRATOR TRANSBORDO",
    "tt": "TRATOR TRANSBORDO", "tb": "TRATOR TRANSBORDO",
    "caminhao": "CAMINHÃO", "cm": "CAMINHÃO", "cv": "CAMINHÃO", "ch": "CAMINHÃO", "caminhao cv": "CAMINHÃO",
    "apoio": "APOIO", "outro": "OUTRO", "outros": "OUTRO",
}
_STATUS_ALIASES = {
    "em atividade": "EM ATIVIDADE", "ativo": "EM ATIVIDADE", "atividade": "EM ATIVIDADE", "operando": "EM ATIVIDADE",
    "aguardando": "AGUARDANDO", "disponivel": "AGUARDANDO", "reserva": "AGUARDANDO",
    "manutencao": "MANUTENÇÃO", "em manutencao": "MANUTENÇÃO", "oficina": "MANUTENÇÃO",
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
            source TEXT NOT NULL DEFAULT 'cadastro',
            updated_by INTEGER,
            updated_at INTEGER NOT NULL,
            implement TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (unit_code, fleet)
        )""")
    columns = {row[1] for row in conn.execute("PRAGMA main.table_info(field_front_equipment)")}
    if "implement" not in columns:
        conn.execute("ALTER TABLE main.field_front_equipment ADD COLUMN implement TEXT NOT NULL DEFAULT ''")
    conn.execute("""CREATE INDEX IF NOT EXISTS main.ix_field_front_equipment_front
                    ON field_front_equipment(unit_code, front_key)""")
    conn.execute(FIELD_EQUIPMENT_STATUSES_SQL)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS main.field_equipment_orders (
            unit_code TEXT NOT NULL,
            fleet TEXT NOT NULL COLLATE NOCASE,
            os_number TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            opened_at INTEGER,
            forecast_at INTEGER,
            imported_by INTEGER,
            imported_at INTEGER NOT NULL,
            PRIMARY KEY (unit_code, fleet, os_number)
        )""")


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


def _equipment_statuses(conn, unit: str) -> dict[str, str]:
    custom = conn.execute("SELECT label,status_group FROM field_equipment_statuses WHERE unit_code=? ORDER BY label", (unit,))
    return {**EQUIPMENT_STATUSES, **dict(custom)}


def equipment_status(value: Any, statuses: dict[str, str]) -> str:
    text = _text(value, "status").upper()
    if not text:
        return DEFAULT_STATUS
    status = text if text in statuses else _STATUS_ALIASES.get(normalize_label(text))
    if status not in statuses:
        raise ValueError("Situação inválida.")
    return status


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


def _timestamp_or_none(value: Any) -> int | None:
    if value in (None, ""):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Data da O.S. inválida.") from exc
    if not 946684800 <= number <= 4102444800:
        raise ValueError("Data da O.S. inválida.")
    return number


def _authorize_edit(conn, actor: dict, *, import_orders: bool = False, delete: bool = False) -> None:
    user = conn.execute("SELECT role,is_active FROM auth.users WHERE id=?", (actor["id"],)).fetchone()
    if not user or not user["is_active"]:
        raise PermissionError("Sem permissão para alterar os equipamentos das frentes.")
    access = module_access_from_conn(conn, int(actor["id"]), role=user["role"])
    if not access["equipment"]["edit"]:
        raise PermissionError("Sem permissão para alterar os equipamentos das frentes.")
    if delete and not access["equipment_delete"]["view"]:
        raise PermissionError("Sem permissão para excluir equipamentos.")
    if import_orders and not access["dashboard"]["edit"]:
        raise PermissionError("Para importar O.S. também é preciso ter edição da Posição de Campo.")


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
                raw = str(item[0]).strip()
                key, label = _front(raw)
                if key:
                    fronts[key] = raw if raw.isdecimal() else label
            except ValueError:
                continue
    return fronts


def _order(row) -> dict[str, Any]:
    return {"number": row["os_number"], "description": row["description"], "opened_at": row["opened_at"],
            "forecast_at": row["forecast_at"], "source": "select"}


def _orders_by_fleet(conn, unit: str) -> dict[str, list[dict[str, Any]]]:
    orders: dict[str, list[dict[str, Any]]] = {}
    for row in conn.execute("""SELECT * FROM field_equipment_orders WHERE unit_code=?
                               ORDER BY COALESCE(opened_at, 0) DESC, os_number""", (unit,)):
        orders.setdefault(row["fleet"].casefold(), []).append(_order(row))
    return orders


def _item(row, fronts: dict[str, str], orders: list[dict[str, Any]], statuses: dict[str, str]) -> dict[str, Any]:
    kind = KIND_BY_FLEET_PREFIX.get(row["fleet"][:2], row["kind"])
    manual_group = statuses.get(row["status"], "active")
    manual_bo = {"number": row["bo_number"], "description": row["bo_description"], "opened_at": row["bo_opened_at"],
                 "forecast_at": row["bo_forecast_at"], "source": "cadastro"} if manual_group == "maintenance" and (
        row["bo_number"] or row["bo_description"] or row["bo_opened_at"]) else None
    # O.S. aberta no SELECT manda: o equipamento está em manutenção enquanto ela vier.
    in_orders = bool(orders)
    return {
        "fleet": row["fleet"], "kind": kind, "implement": "" if kind == "COLHEDORA" else row["implement"],
        "status": MAINTENANCE_STATUS if in_orders else row["status"],
        "registered_status": row["status"],
        "group": "maintenance" if in_orders else manual_group,
        "front": fronts.get(row["front_key"], row["front_label"]), "front_key": row["front_key"],
        "front_in_position": not row["front_key"] or row["front_key"] in fronts,
        "bo": orders[0] if in_orders else manual_bo,
        "registered_bo": manual_bo,
        "orders": orders,
        "updated_at": row["updated_at"], "updated_by": row["updated_by_name"] or "-",
    }


def _list(conn, unit: str, fronts: dict[str, str], statuses: dict[str, str]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """(equipamentos do cadastro, O.S. do SELECT de frotas não cadastradas)."""
    orders = _orders_by_fleet(conn, unit)
    rows = conn.execute(
        """SELECT e.*, u.name AS updated_by_name FROM field_front_equipment e
           LEFT JOIN auth.users u ON u.id=e.updated_by WHERE e.unit_code=?""", (unit,)).fetchall()
    kinds = {kind: index for index, kind in enumerate(EQUIPMENT_KINDS)}
    items = [_item(row, fronts, orders.get(row["fleet"].casefold(), []), statuses) for row in rows]
    items.sort(key=lambda item: (not item["front_key"], natural_key(item["front"] or ""),
                                 kinds.get(item["kind"], 50), item["kind"], natural_key(item["fleet"])))
    registered = {item["fleet"].casefold() for item in items}
    unregistered = [{"fleet": entries[0].get("fleet") or fleet, **entries[0], "count": len(entries)}
                    for fleet, entries in orders.items() if fleet not in registered]
    for entry in unregistered:
        entry["fleet"] = entry["fleet"].upper()
    unregistered.sort(key=lambda entry: natural_key(entry["fleet"]))
    return items, unregistered


def _payload(conn, unit: str) -> dict[str, Any]:
    fronts = _position_fronts(conn, unit)
    statuses = _equipment_statuses(conn, unit)
    items, unregistered = _list(conn, unit, fronts, statuses)
    last = conn.execute(
        """SELECT o.imported_at, u.name FROM field_equipment_orders o LEFT JOIN auth.users u ON u.id=o.imported_by
           WHERE o.unit_code=? ORDER BY o.imported_at DESC LIMIT 1""", (unit,)).fetchone()
    return {"unit": unit, "equipment": items, "orders_unregistered": unregistered,
            "kinds": list(EQUIPMENT_KINDS), "kind_prefixes": KIND_BY_FLEET_PREFIX,
            "statuses": [{"label": label, "group": group, "custom": label not in EQUIPMENT_STATUSES}
                         for label, group in statuses.items()],
            "fronts": [{"key": key, "label": fronts[key]} for key in sorted(fronts, key=natural_key)],
            "last_import": {"at": last[0], "by": last[1] or "-"} if last else None}


def list_front_equipment(unit: Any) -> dict[str, Any]:
    code = _unit(unit)
    with connection() as conn:
        return _payload(conn, code)


def paginate_equipment(data: dict[str, Any], page: PageRequest, loose_page: PageRequest, *,
                       front: str | None = None, search: str = "", kind: str = "", down: bool = False) -> dict[str, Any]:
    equipment = data["equipment"]
    fronts = {item["key"]: item["label"] for item in data["fronts"]}
    for item in equipment:
        fronts.setdefault(item["front_key"], item["front"])
    if front not in fronts:
        front = equipment[0]["front_key"] if equipment else next(iter(fronts), None)
    front_items = [item for item in equipment if item["front_key"] == front]
    term = search.strip().lower()

    def matches(item):
        if kind and item["kind"] != kind:
            return False
        if down and item["group"] not in {"maintenance", "stopped"}:
            return False
        if not term:
            return True
        label = f'Frente {item["front"]}' if item["front"] else "Reserva"
        orders = item["orders"] or [item["bo"] or {}]
        values = [label, item["fleet"], item["kind"], item["implement"], item["status"]]
        values.extend(order.get(field) for order in orders for field in ("number", "description"))
        return term in " ".join(str(value) for value in values if value).lower()

    selected = [item for item in front_items if matches(item)]
    window, pagination = page.window(len(selected))
    loose = data["orders_unregistered"]
    loose_window, loose_pagination = loose_page.window(len(loose))
    return {
        **data, **pagination,
        "equipment": selected[window],
        "orders_unregistered": loose[loose_window],
        "unregistered_pagination": loose_pagination,
        "front_options": [{"key": key, "label": label} for key, label in fronts.items()],
        "selected_front": front,
        "front_total": len(front_items),
        "front_kind_counts": Counter(item["kind"] for item in front_items),
        "front_status_counts": Counter(item["group"] for item in front_items),
        "front_in_position": not front_items or front_items[0]["front_in_position"],
    }


def save_equipment_status_option(actor: dict, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Dados da situação inválidos.")
    unit = _unit(payload.get("unit"))
    label = _text(payload.get("label"), "status").upper()
    original = _text(payload.get("original_label"), "status").upper()
    group = payload.get("group")
    if not label or group not in EQUIPMENT_STATUSES.values():
        raise ValueError("Informe o nome e o grupo operacional da situação.")
    if label in EQUIPMENT_STATUSES or original in EQUIPMENT_STATUSES:
        raise ValueError("As situações padrão são usadas no painel e na importação de O.S.")
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor)
        current = _equipment_statuses(conn, unit)
        if original and original not in current:
            raise ValueError("Situação não encontrada. Atualize a lista de situações.")
        if label != original and label in current:
            raise ValueError("Já existe uma situação com esse nome nesta unidade.")
        if original:
            conn.execute("UPDATE field_equipment_statuses SET label=?,status_group=? WHERE unit_code=? AND label=?",
                         (label, group, unit, original))
            if label != original:
                conn.execute("UPDATE field_front_equipment SET status=? WHERE unit_code=? AND status=?", (label, unit, original))
        else:
            conn.execute("INSERT INTO field_equipment_statuses(unit_code,label,status_group) VALUES (?,?,?)", (unit, label, group))
        return _payload(conn, unit)


def set_front_equipment_status(actor: dict, payload: Any) -> dict[str, Any]:
    """Troca a situação do cadastro (clique na tela). Saindo da manutenção, a O.S. digitada na
    tela deixa de aparecer; a do SELECT continua até sair do SELECT."""
    if not isinstance(payload, dict):
        raise ValueError("Dados do equipamento inválidos.")
    code = _unit(payload.get("unit"))
    fleet = _fleet(payload.get("fleet"))
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor)
        statuses = _equipment_statuses(conn, code)
        status = equipment_status(payload.get("status"), statuses)
        keep = statuses[status] == "maintenance"
        if not conn.execute(
                """UPDATE field_front_equipment SET status=?, updated_by=?, updated_at=?,
                       bo_number=CASE WHEN ? THEN bo_number ELSE '' END,
                       bo_description=CASE WHEN ? THEN bo_description ELSE '' END,
                       bo_opened_at=CASE WHEN ? THEN bo_opened_at END,
                       bo_forecast_at=CASE WHEN ? THEN bo_forecast_at END
                   WHERE unit_code=? AND fleet=?""",
                (status, actor["id"], int(time.time()), keep, keep, keep, keep, code, fleet)).rowcount:
            raise ValueError("Equipamento não encontrado. Atualize a lista.")
        return _payload(conn, code)


def save_front_equipment(actor: dict, payload: Any) -> dict[str, Any]:
    """Cadastro na tela: inclui (sem ``original_fleet``) ou altera um equipamento. A O.S. digitada
    só é guardada com a situação em manutenção."""
    if not isinstance(payload, dict):
        raise ValueError("Dados do equipamento inválidos.")
    code = _unit(payload.get("unit"))
    fleet = _fleet(payload.get("fleet"))
    original = _fleet(payload["original_fleet"]) if payload.get("original_fleet") else None
    kind = KIND_BY_FLEET_PREFIX.get(fleet[:2]) or equipment_kind(payload.get("kind"))
    implement = "" if kind == "COLHEDORA" else _text(payload.get("implement"), "implement").upper()
    front_key, front_label = _front(payload.get("front"))
    now = int(time.time())
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor)
        statuses = _equipment_statuses(conn, code)
        status = equipment_status(payload.get("status"), statuses)
        maintenance = statuses[status] == "maintenance"
        bo_number = _text(payload.get("bo_number"), "bo_number") if maintenance else ""
        bo_description = _text(payload.get("bo_description"), "bo_description") if maintenance else ""
        bo_opened_at = _timestamp_or_none(payload.get("bo_opened_at")) if maintenance else None
        bo_forecast_at = _timestamp_or_none(payload.get("bo_forecast_at")) if maintenance else None
        taken = conn.execute("SELECT 1 FROM field_front_equipment WHERE unit_code=? AND fleet=?",
                             (code, fleet)).fetchone()
        if original is None:
            if taken:
                raise ValueError(f"A frota {fleet} já está cadastrada na {code}.")
            if conn.execute("SELECT COUNT(*) FROM field_front_equipment WHERE unit_code=?",
                            (code,)).fetchone()[0] >= MAX_EQUIPMENT:
                raise ValueError("Limite de equipamentos da unidade atingido.")
        else:
            item = conn.execute("SELECT front_key FROM field_front_equipment WHERE unit_code=? AND fleet=?",
                                (code, original)).fetchone()
            if not item:
                raise ValueError("Equipamento não encontrado. Atualize a lista.")
            if "expected_front_key" in payload and item["front_key"] != payload["expected_front_key"]:
                raise ValueError("A frente deste equipamento mudou. Atualize a lista e tente novamente.")
            if original.casefold() != fleet.casefold():
                if taken:
                    raise ValueError(f"A frota {fleet} já está cadastrada na {code}.")
                conn.execute("DELETE FROM field_front_equipment WHERE unit_code=? AND fleet=?", (code, original))
        conn.execute(
            """INSERT INTO field_front_equipment(unit_code,fleet,kind,front_key,front_label,status,bo_number,
                   bo_description,bo_opened_at,bo_forecast_at,source,updated_by,updated_at,implement)
               VALUES (?,?,?,?,?,?,?,?,?,?,'cadastro',?,?,?)
               ON CONFLICT(unit_code, fleet) DO UPDATE SET kind=excluded.kind, front_key=excluded.front_key,
                   front_label=excluded.front_label, status=excluded.status, bo_number=excluded.bo_number,
                   bo_description=excluded.bo_description, bo_opened_at=excluded.bo_opened_at,
                   bo_forecast_at=excluded.bo_forecast_at, updated_by=excluded.updated_by,
                   updated_at=excluded.updated_at, implement=excluded.implement""",
            (code, fleet, kind, front_key, front_label, status, bo_number, bo_description, bo_opened_at,
             bo_forecast_at, actor["id"], now, implement))
        return {"fleet": fleet, **_payload(conn, code)}


def transfer_front_equipment(actor: dict, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict) or not all(isinstance(payload.get(field), str) for field in ("expected_front_key", "front")):
        raise ValueError("Informe a origem e a frente de destino.")
    code = _unit(payload.get("unit"))
    fleet = _fleet(payload.get("fleet"))
    destination, label = _front(payload["front"])
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor)
        fronts = _position_fronts(conn, code)
        if destination and destination not in fronts:
            raise ValueError("Escolha uma frente de destino da unidade selecionada.")
        item = conn.execute("SELECT front_key FROM field_front_equipment WHERE unit_code=? AND fleet=?",
                            (code, fleet)).fetchone()
        if not item:
            raise ValueError("Equipamento não encontrado. Atualize a lista.")
        if item["front_key"] != destination:
            if item["front_key"] != payload["expected_front_key"]:
                raise ValueError("A frente deste equipamento mudou. Atualize a lista e tente novamente.")
            conn.execute("""UPDATE field_front_equipment SET front_key=?, front_label=?, updated_by=?, updated_at=?
                            WHERE unit_code=? AND fleet=?""",
                         (destination, fronts.get(destination, label), actor["id"], int(time.time()), code, fleet))
        return _payload(conn, code)


def delete_front_equipment(actor: dict, unit: Any, fleet: Any) -> dict[str, Any]:
    code = _unit(unit)
    value = _fleet(fleet)
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor, delete=True)
        if not conn.execute("DELETE FROM field_front_equipment WHERE unit_code=? AND fleet=?", (code, value)).rowcount:
            raise ValueError("Equipamento não encontrado. Atualize a lista.")
        return _payload(conn, code)


def import_equipment_orders(actor: dict, records: Any, *, filename: str = "") -> dict[str, Any]:
    """Excel do SELECT de abertura de O.S.: substitui as O.S. de cada unidade do arquivo."""
    if not isinstance(records, list) or not records:
        raise ValueError("Nenhuma O.S. encontrada na planilha.")
    if len(records) > MAX_ORDERS:
        raise ValueError(f"A planilha excede o limite de {MAX_ORDERS} O.S.")
    prepared: dict[str, dict[tuple[str, str], tuple]] = {}
    for record in records:
        line = record.get("line", "?")
        try:
            code = _unit(record.get("unit_code"))
            fleet = _fleet(record.get("fleet"))
            number = _text(record.get("bo_number"), "bo_number")
            description = _text(record.get("bo_description"), "bo_description")
            if not number and not description:
                continue  # linha sem O.S. (equipamento sem manutenção aberta)
            row = (fleet, number or f"sem número (linha {line})", description,
                   _timestamp_or_none(record.get("bo_opened_at")), _timestamp_or_none(record.get("bo_forecast_at")))
        except ValueError as exc:
            raise ValueError(f"Linha {line}: {exc}") from exc
        prepared.setdefault(code, {})[(fleet.casefold(), row[1])] = row
    units_in_file = {_unit(record.get("unit_code")) for record in records if record.get("unit_code")}
    now = int(time.time())
    by_unit = {}
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _authorize_edit(conn, actor, import_orders=True)
        for code in sorted(units_in_file):
            rows = prepared.get(code, {})
            removed = conn.execute("DELETE FROM field_equipment_orders WHERE unit_code=?", (code,)).rowcount
            conn.executemany(
                """INSERT INTO field_equipment_orders(unit_code,fleet,os_number,description,opened_at,forecast_at,
                       imported_by,imported_at) VALUES (?,?,?,?,?,?,?,?)""",
                [(code, *row, actor["id"], now) for row in rows.values()])
            items, unregistered = _list(conn, code, _position_fronts(conn, code), _equipment_statuses(conn, code))
            by_unit[code] = {"orders": len(rows), "previous": removed,
                             "maintenance": sum(1 for item in items if item["orders"]),
                             "unregistered": [entry["fleet"] for entry in unregistered]}
    return {"units": by_unit, "filename": str(filename or "")[:200]}
