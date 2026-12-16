"""Login, logout e sessão atual (rotas avaliadas antes da checagem global de permissão)."""
from http import HTTPStatus

from ...config import SESSION_COOKIE, STATIC_DIR
from ...models.module_access import get_module_access, landing_page
from ...models.production import get_user_access as get_production_user_access
from ...models.users import change_initial_password, delete_session, login_user
from ..auth import (
    PASSWORD_CHANGE_PATH,
    _auth_cookie,
    _clear_auth_cookie,
    _clear_login_failures,
    _login_blocked,
    _record_login_failure,
)
from ..http import _cookies, _file, _page, _redirect


def _login_response(req, user, token, remember_me):
    if user["require_password_change"]:
        landing = PASSWORD_CHANGE_PATH
    else:
        modules = get_module_access(user["id"])
        production = get_production_user_access(user["id"])
        landing = landing_page(modules, production)
    return req.json(HTTPStatus.OK, {"user": user, "landing_page": landing},
                    [_auth_cookie(token, req.environ, remember_me=remember_me)])


def handle(req):
    path, method, user, environ = req.path, req.method, req.user, req.environ

    if path == "/login" and method == "GET":
        if user:
            return _redirect(req.start_response, user.get("home_path", "/"))
        return _page(req.start_response, "login.html")

    # A imagem passa pelo aplicativo para receber o tipo WebP mesmo quando /assets/ é servido pela hospedagem.
    if path == "/login/imagem.webp" and method == "GET":
        return _file(req.start_response, STATIC_DIR / "assets" / "login-field-sunrise-v1.webp")

    if path == PASSWORD_CHANGE_PATH and method == "GET":
        if not user or not user["require_password_change"]:
            return _redirect(req.start_response, "/login")
        return _page(req.start_response, "login.html", page="password_change")

    if path == "/register" and method == "GET":
        return _redirect(req.start_response, "/login")

    if path == "/api/auth/register" and method == "POST":
        return req.error(HTTPStatus.NOT_FOUND, "Cadastro público desativado.")

    if path == "/api/auth/login" and method == "POST":
        try:
            payload = req.body()
        except ValueError as exc:
            return req.error(HTTPStatus.BAD_REQUEST, exc)
        username = str(payload.get("name", ""))
        password = str(payload.get("password", ""))
        remember_me = payload.get("remember_me", False)
        if not isinstance(remember_me, bool):
            return req.error(HTTPStatus.BAD_REQUEST, "Lembrar de mim deve ser verdadeiro ou falso.")
        if _login_blocked(environ, username):
            return req.error(HTTPStatus.TOO_MANY_REQUESTS, "Muitas tentativas de login. Aguarde alguns minutos.")
        try:
            login = login_user(
                username, password, remember_me=remember_me,
                replace_token=_cookies(environ).get(SESSION_COOKIE),
            )
        except ValueError:
            login = None
        if not login:
            _record_login_failure(environ, username)
            return req.error(HTTPStatus.UNAUTHORIZED, "Nome ou senha inválidos.")
        _clear_login_failures(environ, username)
        logged, token = login
        return _login_response(req, logged, token, remember_me)

    if path == "/api/auth/change-initial-password" and method == "POST":
        if not user:
            return req.error(HTTPStatus.UNAUTHORIZED, "A sessão expirou. Entre novamente.")
        if not user["require_password_change"]:
            return req.error(HTTPStatus.FORBIDDEN, "A troca de senha já foi concluída.")

        def change_password():
            payload = req.body()
            password = payload.get("password")
            if not isinstance(password, str) or not password:
                raise ValueError("Informe a nova senha.")
            if password != payload.get("confirmation"):
                raise ValueError("As senhas não conferem.")
            updated, token, remember_me = change_initial_password(_cookies(environ)[SESSION_COOKIE], password)
            return _login_response(req, updated, token, remember_me)

        return req.guarded(change_password)

    if path == "/api/auth/logout" and method == "POST":
        token = _cookies(environ).get(SESSION_COOKIE)
        delete_session(token)
        return req.json(HTTPStatus.OK, {"ok": True}, [_clear_auth_cookie(environ)])

    if path == "/api/auth/me" and method == "GET":
        if not user:
            return req.error(HTTPStatus.UNAUTHORIZED, "Sessão expirada.")
        if not user["require_password_change"]:
            return req.json(HTTPStatus.OK, {"user": user})

    return None
