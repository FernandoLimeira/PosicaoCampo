"""Páginas HTML, arquivos estáticos e a resposta 404 final (sempre por último)."""
from http import HTTPStatus
from pathlib import Path

from ...config import STATIC_DIR
from ...models.module_access import user_can
from ..http import _file, _page, _redirect, _respond

STATIC_ROOTS = {"css", "js", "assets"}
PAGE_ROUTES = {
    "/usuarios/cadastro": ("usuarios.html", "users"),
    "/emitir-posicao-global": ("emissao.html", "emission"),
    "/": ("index.html", "dashboard"),
    "/ctt/equipamentos": ("equipamentos.html", "equipment"),
    "/sacarose": ("sacarose.html", "sacarose"),
    "/entrega-ctt/consultas": ("entrega.html", "delivery_queries"),
    "/producao": ("producao.html", "production"),
    "/producao/ordens-servico": ("producao.html", "service_orders"),
    "/producao/consultas": ("producao.html", "production_queries"),
    "/producao/cadastros": ("producao.html", "production_catalog"),
    "/producao/fertirrigacao": ("producao.html", "production_fert"),
    "/setores": ("setores.html", "sectors"),
    "/relatorios": ("relatorios.html", "reports"),
    "/retornos": ("retornos.html", "returns"),
    "/historico": ("historico.html", "history"),
    "/usuarios": ("usuarios.html", "users"),
}
PUBLIC_STATIC_FILES = {
    ("css", "base.css"),
    ("css", "auth.css"),
    ("css", "base.dark.css"),
    ("css", "auth.dark.css"),
    ("js", "login.js"),
    ("assets", "cornfield.svg"),
    ("assets", "login-field-sunrise-v1.png"),
    ("assets", "inter-variable-latin.woff2"),
}


def handle(req):
    """Trata páginas e estáticos; qualquer outra rota recebe 404 em texto."""
    path, method, user, start_response = req.path, req.method, req.user, req.start_response

    if path == "/sem-acesso" and method == "GET":
        if not user:
            return _redirect(start_response, "/login")
        return _respond(start_response, HTTPStatus.FORBIDDEN,
                        b"Nenhum modulo liberado para esta conta. Solicite acesso ao administrador.",
                        [("Content-Type", "text/plain; charset=utf-8")])

    # A antiga página de resumo da Entrega CTT virou o painel e o relatório gerencial da
    # Posição de Campo; o endereço antigo leva para lá.
    if path == "/entrega-ctt" and method == "GET":
        return _redirect(start_response, "/" if user else "/login")

    if path in PAGE_ROUTES and method == "GET":
        if not user:
            return _redirect(start_response, "/login")
        if path in {"/usuarios", "/usuarios/cadastro"} and not user_can(user, "users", "view"):
            return req.error(HTTPStatus.FORBIDDEN, "Sem acesso ao módulo Usuários.")
        if path in {"/producao", "/producao/ordens-servico", "/producao/consultas", "/producao/cadastros",
                    "/producao/fertirrigacao"} and not user.get("production_access", {}).get("enabled"):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui acesso à Produção Agrícola.")
        page_key = PAGE_ROUTES[path][1]
        if page_key == "production_fert" and not user_can(user, "fert"):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui acesso à Fertirrigação.")
        # Consultas SQL da Entrega CTT fazem parte do módulo Posição de Campo (CTT).
        if page_key == "delivery_queries" and not user_can(user, "dashboard"):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui acesso à Entrega CTT.")
        if page_key == "equipment" and not (user_can(user, "equipment") or user_can(user, "dashboard")):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui acesso aos Equipamentos do CTT.")
        if page_key not in {"delivery_queries", "equipment", "production", "service_orders", "production_queries", "production_catalog", "production_fert", "users"} and not user_can(user, page_key):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui acesso a este módulo.")
        if path == "/usuarios/cadastro":
            return _redirect(start_response, "/usuarios?novo=1")
        template, page = PAGE_ROUTES[path]
        return _page(start_response, template, user=user, page=page)

    parts = [part for part in path.split("/") if part]
    if method == "GET" and parts and parts[0] in STATIC_ROOTS:
        public_file = len(parts) == 2 and tuple(parts) in PUBLIC_STATIC_FILES
        if not user and not public_file:
            return _respond(start_response, HTTPStatus.NOT_FOUND, "Arquivo não encontrado.".encode("utf-8"))
        candidate = (STATIC_DIR / Path(*parts)).resolve()
        root = (STATIC_DIR / parts[0]).resolve()
        if root == candidate or root in candidate.parents:
            return _file(start_response, candidate, versioned=bool(req.param("v")))

    return _respond(start_response, HTTPStatus.NOT_FOUND, "Rota não encontrada.".encode("utf-8"))
