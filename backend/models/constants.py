"""Constantes de domínio sem dependências internas.

Este módulo não importa nada do pacote ``backend``: pode ser usado por
qualquer camada (models, services, controllers) sem risco de import circular.
"""

ALLOWED_UNIT_CODES = ("PPT", "NRD", "RBR", "PST")
WEIGHING_BATCH_KEY = "field_weighings_batch_id"
UNIT_DEFINITIONS = {
    "PPT": {"name": "PARAGUAÇU PAULISTA", "position": 0},
    "NRD": {"name": "NARANDIBA", "position": 1},
    "RBR": {"name": "RIO BRILHANTE", "position": 2},
    "PST": {"name": "PASSA TEMPO", "position": 3},
}
METRIC_DEFINITIONS = (
    ("🏭", "INDÚSTRIA", "TN/H", ""),
    ("⚙️", "MOAGEM TURNO", "TN/H", ""),
    ("🚚", "ENTREGA TURNO", "TN/H", ""),
    ("⬡", "ESTOQUE", "CARGAS", "stock"),
    ("⚙️", "MOAGEM ÚLTIMAS 3H", "TN/H", ""),
    ("🚚", "ENTREGA ÚLTIMAS 3H", "TN/H", ""),
)

ROLE_ADMIN = "admin"
ROLE_USER = "user"
ROLE_COORDINATOR = "coordinator"
ROLE_ANALYST = "analyst"
ALLOWED_ROLES = {ROLE_ADMIN, ROLE_USER, ROLE_COORDINATOR, ROLE_ANALYST}

# Limite único de tamanho do setor, compartilhado por posição, Sacarose e base.
MAX_SECTOR_LENGTH = 24

# Polo MS: a seção agrupa vários setores. Na Posição de Campo o código digitado na 2ª coluna é a
# seção (ex.: 67614) e o setor (1, 2…) vai na 6ª posição da linha. Na Base de Setores o par fica
# gravado como sector=<seção>, section=<setor> (formato já existente, sem migração).
SECTION_POLE_UNITS = frozenset({"RBR", "PST"})

# Ordem de exibição das unidades na Sacarose.
SACAROSE_UNIT_CODES = ("NRD", "PPT", "RBR", "PST")
