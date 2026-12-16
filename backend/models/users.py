"""Usuários, credenciais, sessões e administração de contas (usuarios.db)."""
import re
import sqlite3
import time
import unicodedata
from typing import Any

from ..config import MIN_PASSWORD_LENGTH, REMEMBER_SESSION_TTL_SECONDS, SESSION_TTL_SECONDS
from ..services.pagination import PageRequest
from .constants import ALLOWED_ROLES, ALLOWED_UNIT_CODES, ROLE_ADMIN, ROLE_USER
from .module_access import (
    MODULE_EDIT_DEPENDENCIES, PRODUCTION_SCOPE_KEYS, legacy_emission_scope, legacy_module_access, legacy_production_scope,
    module_access_from_conn, normalize_module_access,
    validate_delegated_grants, validate_delegated_target, write_module_access,
)
from .production import (
    decorate_user_payload, detach_user_data_before_delete, normalize_user_access, write_user_access,
)
from .security import hash_password, new_session_token, token_digest, verify_password
from .storage import ALL_USER_REFERENCES, auth_connection, connection

USER_FIELDS = ("id", "name", "role", "is_active", "created_at", "email", "base_unit", "require_password_change")
USER_COLUMNS = ", ".join(USER_FIELDS)
_DUMMY_PASSWORD_HASH = hash_password("__invalid_user_timing_guard__")


def _validate_credentials(name: str, password: str) -> tuple[str, str]:
    cleaned_name = name.strip()
    if not cleaned_name:
        raise ValueError("Informe o nome do usuário.")
    if not password:
        raise ValueError("Informe a senha.")
    _validate_password(password)
    if len(cleaned_name) > 80:
        raise ValueError("O nome do usuário deve ter no máximo 80 caracteres.")
    return cleaned_name, password


def _validate_password(password: str) -> None:
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"A senha deve ter pelo menos {MIN_PASSWORD_LENGTH} caracteres.")
    if len(password) > 256:
        raise ValueError("A senha deve ter no máximo 256 caracteres.")


def _user_payload(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "role": row["role"] if row["role"] in ALLOWED_ROLES else ROLE_USER,
        "is_active": bool(row["is_active"]),
        "created_at": int(row["created_at"] or 0),
        "email": row["email"] or "",
        "base_unit": row["base_unit"] if row["base_unit"] in ALLOWED_UNIT_CODES else "PPT",
        "require_password_change": bool(row["require_password_change"]),
    }


def create_user(name: str, password: str, *, role: str = ROLE_USER,
                base_unit: str = "PPT", email: str = "", is_active: bool = True,
                production_access: Any = None, module_access: Any = None, actor_id: int | None = None,
                require_password_change: bool = False) -> dict[str, Any]:
    cleaned_name, password = _validate_credentials(name, password)
    if not isinstance(role, str) or role not in ALLOWED_ROLES:
        raise ValueError("Nível de acesso inválido.")
    if not isinstance(base_unit, str) or base_unit not in ALLOWED_UNIT_CODES:
        raise ValueError("Unidade base inválida.")
    if not isinstance(is_active, bool):
        raise ValueError("Situação do usuário inválida.")
    if not isinstance(email, str):
        raise ValueError("E-mail inválido.")
    email = email.strip()
    if len(email) > 254 or (email and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email)):
        raise ValueError("Informe um e-mail válido (máximo de 254 caracteres).")
    access = normalize_user_access(production_access)
    permissions = normalize_module_access(module_access)
    if permissions is not None and not PRODUCTION_SCOPE_KEYS.intersection(permissions):
        permissions.update(legacy_production_scope(permissions, enabled=access["enabled"]))
    if permissions is not None:
        for key, flags in legacy_emission_scope(permissions).items():
            permissions.setdefault(key, flags)
    now = int(time.time())
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if actor_id is not None:
            actor = conn.execute("SELECT role FROM users WHERE id=? AND is_active=1", (actor_id,)).fetchone()
            if permissions is None and (not actor or actor["role"] != "admin"):
                raise ValueError("Informe os acessos de cada módulo.")
            validate_delegated_grants(conn, actor_id, permissions or {}, access)
        try:
            cursor = conn.execute(
                """INSERT INTO users
                   (name, password_hash, role, is_active, created_at, email, base_unit, require_password_change)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (cleaned_name, hash_password(password), role, int(is_active), now, email, base_unit,
                 int(require_password_change)),
            )
        except sqlite3.IntegrityError as exc:
            raise ValueError("Este nome de usuário já está cadastrado.") from exc
        user_id = int(cursor.lastrowid)
        if role != ROLE_ADMIN:
            write_user_access(conn, user_id, access, now=now)
            if permissions is None:
                # Cadastro sem acessos informados (só o Administrador pode): grava o
                # padrão legado explicitamente em vez de depender de ausência de registro.
                permissions = legacy_module_access()
                permissions.update(legacy_production_scope(permissions, enabled=access["enabled"]))
            write_module_access(conn, user_id, permissions, now=now)
        row = conn.execute(
            f"SELECT {USER_COLUMNS} FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    return _user_payload(row)


def create_or_update_admin(name: str, password: str) -> dict[str, Any]:
    cleaned_name, password = _validate_credentials(name, password)
    password_hash = hash_password(password)
    now = int(time.time())
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        existing_target = conn.execute(
            "SELECT id FROM users WHERE name = ? COLLATE NOCASE",
            (cleaned_name,),
        ).fetchone()
        if existing_target:
            user_id = int(existing_target["id"])
        else:
            cursor = conn.execute(
                "INSERT INTO users (name, password_hash, role, is_active, created_at) VALUES (?, ?, 'user', 1, ?)",
                (cleaned_name, password_hash, now),
            )
            user_id = int(cursor.lastrowid)

        # O utilitário recupera esta conta, sem rebaixar outros administradores.
        conn.execute(
            """UPDATE users SET name = ?, password_hash = ?, role = 'admin', is_active = 1,
               require_password_change = 0 WHERE id = ?""",
            (cleaned_name, password_hash, user_id),
        )

        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))

        result = conn.execute(
            f"SELECT {USER_COLUMNS} FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    return _user_payload(result)

def has_admin() -> bool:
    with auth_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM users WHERE role = 'admin' AND is_active = 1 LIMIT 1"
        ).fetchone()
    return bool(row)


def list_users(current_user_id: int) -> list[dict[str, Any]]:
    return _users_list(current_user_id)["users"]


def list_users_page(current_user_id: int, page: PageRequest, search: str = "") -> dict[str, Any]:
    return _users_list(current_user_id, page, search)


def _user_search_text(value: str) -> str:
    return "".join(char for char in unicodedata.normalize("NFD", value.lower()) if not unicodedata.combining(char))


def _users_list(current_user_id: int, page: PageRequest | None = None, search: str = "") -> dict[str, Any]:
    with auth_connection() as conn:
        rows = conn.execute(
            f"SELECT {USER_COLUMNS} FROM users WHERE role <> 'admin' OR id = ? "
            "ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, name COLLATE NOCASE ASC, id ASC",
            (current_user_id,),
        ).fetchall()
        total = len(rows)
        pagination = {}
        if page:
            term = _user_search_text(search.strip())
            if term:
                roles = {"admin": "Administrador", "coordinator": "Coordenador",
                         "analyst": "Analista", "user": "Usuário padrão"}
                rows = [row for row in rows if term in _user_search_text(" ".join((
                    row["name"], row["email"] or "Não informado", row["base_unit"] or "PPT",
                    roles.get(row["role"], "Usuário padrão"), "Ativo" if row["is_active"] else "Inativo",
                )))]
            window, pagination = page.window(len(rows))
            rows = rows[window]
        users = [_user_payload(row) for row in rows]
        for payload in users:
            decorate_user_payload(conn, payload)
            modules = module_access_from_conn(conn, payload["id"], role=payload["role"])
            if page:
                payload["visible_module_count"] = sum(1 for key, flags in modules.items()
                                                      if flags["view"] and key not in MODULE_EDIT_DEPENDENCIES)
                del payload["production_access"]
            else:
                payload["module_access"] = modules
    return {"users": users, "total": total, **pagination}


def _editable_user(conn: sqlite3.Connection, user_id: int, current_user_id: int) -> sqlite3.Row:
    if user_id == current_user_id:
        raise ValueError("Você não pode alterar a própria conta por esta tela.")
    row = conn.execute(
        "SELECT id, name, role, is_active FROM users WHERE id = ? AND role <> 'admin'",
        (user_id,),
    ).fetchone()
    if not row:
        raise ValueError("Usuário não encontrado.")
    validate_delegated_target(conn, current_user_id, user_id)
    return row


# Referências anuladas na exclusão, mas fora de check_integrity: bancos antigos
# podem já ter IDs pendentes nelas e isso não deve impedir a inicialização.
EXTRA_USER_REFERENCES = (
    ("production_statuses", "created_by"), ("production_statuses", "updated_by"),
    ("field_front_notes", "resolved_by"),
)


def delete_user(user_id: int, current_user_id: int) -> None:
    # Reproduz o antigo ON DELETE SET NULL sem FKs entre arquivos diferentes.
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _editable_user(conn, user_id, current_user_id)
        detach_user_data_before_delete(conn, user_id)
        for table, column in ALL_USER_REFERENCES + EXTRA_USER_REFERENCES:
            conn.execute(f"UPDATE main.{table} SET {column}=NULL WHERE {column}=?", (user_id,))
        conn.execute("DELETE FROM auth.users WHERE id = ?", (user_id,))


def set_user_active(user_id: int, is_active: bool, current_user_id: int) -> dict[str, Any]:
    if not isinstance(is_active, bool):
        raise ValueError("Situação do usuário inválida.")
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _editable_user(conn, user_id, current_user_id)
        active_value = 1 if is_active else 0
        conn.execute("UPDATE users SET is_active = ? WHERE id = ?", (active_value, user_id))
        if not is_active:
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        row = conn.execute(
            f"SELECT {USER_COLUMNS} FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    return _user_payload(row)


def reset_user_password(user_id: int, password: str, current_user_id: int) -> None:
    if not password:
        raise ValueError("Informe a nova senha.")
    _validate_password(password)
    password_hash = hash_password(password)
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _editable_user(conn, user_id, current_user_id)
        conn.execute("UPDATE users SET password_hash = ?, require_password_change = 1 WHERE id = ?",
                     (password_hash, user_id))
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))


def _authenticated_row(name: str, password: str) -> sqlite3.Row | None:
    cleaned_name = str(name or "").strip()
    password = str(password or "")
    if not cleaned_name or len(cleaned_name) > 80 or len(password) > 256:
        return None

    with auth_connection() as conn:
        row = conn.execute(
            f"SELECT {USER_COLUMNS}, password_hash FROM users WHERE name = ? COLLATE NOCASE",
            (cleaned_name,),
        ).fetchone()

    if not row:
        verify_password(password, _DUMMY_PASSWORD_HASH)
        return None

    password_ok = verify_password(password, row["password_hash"])
    if not bool(row["is_active"]) or not password_ok:
        return None
    return row


def authenticate_user(name: str, password: str) -> dict[str, Any] | None:
    row = _authenticated_row(name, password)
    return _user_payload(row) if row else None


def login_user(name: str, password: str, *, remember_me: bool, replace_token: str | None) -> tuple[dict, str] | None:
    row = _authenticated_row(name, password)
    if row is None:
        return None
    token = create_session(row["id"], remember_me=remember_me, replace_token=replace_token,
                           expected_password_hash=row["password_hash"])
    return _user_payload(row), token


def create_session(user_id: int, *, remember_me: bool = False, replace_token: str | None = None,
                   expected_password_hash: str | None = None) -> str:
    if not isinstance(remember_me, bool):
        raise ValueError("Lembrar de mim deve ser verdadeiro ou falso.")
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        account = conn.execute("SELECT password_hash FROM users WHERE id = ? AND is_active = 1", (user_id,)).fetchone()
        # A senha pode ter mudado entre a validação e o início da transação.
        if not account or (expected_password_hash is not None and account["password_hash"] != expected_password_hash):
            raise ValueError("Conta indisponível para autenticação.")
        if replace_token:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest(replace_token),))
        return _replace_user_session(conn, user_id, remember_me)


def _replace_user_session(conn: sqlite3.Connection, user_id: int, remember_me: bool) -> str:
    token = new_session_token()
    now = int(time.time())
    lifetime = REMEMBER_SESSION_TTL_SECONDS if remember_me else SESSION_TTL_SECONDS
    conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
    conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
    conn.execute(
        "INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (user_id, token_digest(token), now + lifetime, now),
    )
    return token


def get_user_by_session(token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    now = int(time.time())
    digest = token_digest(token)
    with auth_connection() as conn:
        row = conn.execute(
            f"""
            SELECT {", ".join(f"users.{field}" for field in USER_FIELDS)}
            FROM sessions
            JOIN users ON users.id = sessions.user_id
            WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.is_active = 1
            """,
            (digest, now),
        ).fetchone()
        if not row:
            return None
        return _user_payload(row)


def change_initial_password(token: str, password: str) -> tuple[dict, str, bool]:
    _validate_password(password)
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """SELECT users.id, users.password_hash, sessions.expires_at - sessions.created_at AS lifetime
               FROM sessions JOIN users ON users.id = sessions.user_id
               WHERE sessions.token_hash = ? AND sessions.expires_at > ?
                 AND users.is_active = 1 AND users.require_password_change = 1""",
            (token_digest(token), int(time.time())),
        ).fetchone()
        if not row:
            raise PermissionError("A sessão de troca de senha expirou. Entre novamente.")
        if verify_password(password, row["password_hash"]):
            raise ValueError("Escolha uma senha diferente da provisória.")
        user_id = row["id"]
        conn.execute("UPDATE users SET password_hash = ?, require_password_change = 0 WHERE id = ?",
                     (hash_password(password), user_id))
        remember_me = row["lifetime"] > SESSION_TTL_SECONDS
        new_token = _replace_user_session(conn, user_id, remember_me)
        user = conn.execute(f"SELECT {USER_COLUMNS} FROM users WHERE id = ?", (user_id,)).fetchone()
        return _user_payload(user), new_token, remember_me


def delete_session(token: str | None) -> None:
    if not token:
        return
    with auth_connection() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest(token),))
