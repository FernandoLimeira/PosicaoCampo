"""Herança de layout com escape automático de dados inseridos em HTML."""

from functools import lru_cache
from hashlib import sha256
from os import scandir
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, StrictUndefined, select_autoescape

from ..config import STATIC_DIR, TEMPLATE_DIR
from ..models.module_access import MODULES, production_pages
from ..services.field_status import FIELD_STATUSES

@lru_cache(maxsize=1)
def _asset_version_for_files(signature: tuple) -> str:
    digest = sha256()
    for path, _, _ in signature:
        digest.update(path.name.encode("utf-8"))
        digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def _asset_signatures(directory: Path, suffixes: set[str]):
    with scandir(directory) as entries:
        for entry in entries:
            path = Path(entry.path)
            if entry.is_dir(follow_symlinks=False):
                yield from _asset_signatures(path, suffixes)
            elif path.suffix in suffixes and entry.is_file():
                stat = entry.stat()
                yield path, stat.st_mtime_ns, stat.st_size


def get_asset_version() -> str:
    """Atualiza os endereços dos assets quando o HTML, CSS ou JavaScript muda."""
    return _asset_version_for_files(tuple(sorted((
        *_asset_signatures(STATIC_DIR, {".css", ".js"}),
        *_asset_signatures(TEMPLATE_DIR, {".html"}),
    ))))

environment = Environment(
    loader=FileSystemLoader(str(TEMPLATE_DIR)),
    autoescape=select_autoescape(["html", "xml"]),
    undefined=StrictUndefined,
)


def render_template(name: str, *, user=None, page="login") -> bytes:
    if user is not None and "module_access" not in user:
        user = {**user, "module_access": {item["key"]: {"view": False, "edit": False} for item in MODULES}}
    production = (user or {}).get("production_access", {})
    pages = production_pages((user or {}).get("module_access", {}), production)
    return environment.get_template(name).render(
        user=user, page=page, asset_version=get_asset_version(), modules=MODULES,
        field_statuses=FIELD_STATUSES, production_pages=pages, production_areas={entry[0] for entry in pages},
    ).encode("utf-8")
