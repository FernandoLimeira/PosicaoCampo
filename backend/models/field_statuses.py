"""Situações adicionais de colheita para a Posição de Campo do CTT."""

from typing import Any

from ..services.field_status import FIELD_STATUSES, FIELD_STATUS_GROUP_COLORS, field_status_key
from .storage import connection, validate_actor


def custom_field_statuses(conn) -> dict[str, dict]:
    return {
        row["status_key"]: {"label": row["label"], "group": row["status_group"],
                            "color": FIELD_STATUS_GROUP_COLORS[row["status_group"]],
                            "image_status": row["label"], "aliases": [], "custom": True}
        for row in conn.execute("SELECT status_key,label,status_group FROM field_harvest_statuses ORDER BY label")
    }


def create_field_status(user_id: int, payload: Any) -> dict:
    if not isinstance(payload, dict) or not isinstance(payload.get("label"), str):
        raise ValueError("Informe o nome da situação.")
    label = " ".join(payload["label"].upper().split())
    group = payload.get("group")
    if not 1 <= len(label) <= 32 or not any(char.isalnum() for char in label):
        raise ValueError("Informe um nome de situação com até 32 caracteres.")
    if not isinstance(group, str) or group not in FIELD_STATUS_GROUP_COLORS:
        raise ValueError("Escolha um grupo operacional válido.")
    key = field_status_key(label)
    reserved = {field_status_key(name) for item in FIELD_STATUSES for name in [item["label"], *item["aliases"]]}
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        validate_actor(conn, user_id)
        if key in reserved or key in custom_field_statuses(conn):
            raise ValueError("Já existe uma situação com esse nome.")
        conn.execute("INSERT INTO field_harvest_statuses(status_key,label,status_group) VALUES (?,?,?)", (key, label, group))
        return custom_field_statuses(conn)[key]
