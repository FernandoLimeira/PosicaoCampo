"""Registro de acompanhamento por frente, isolado da posição operacional oficial.

Os apontamentos só alimentam a observação oficial após revisão e salvamento
no formulário da unidade. O registro original permanece no histórico.
"""
import json
import time

from .storage import connection
from .module_access import module_access_from_conn
from ..services.front_identifiers import validated_position_front_key
from ..services.operational_shifts import shift_at, shift_period

UNIT_CODES = {'PPT', 'NRD', 'RBR', 'PST'}
NOTE_KINDS = {
    'observacao': 'Observação',
    'parada': 'Ocorrência / parada',
    'previsao': 'Previsão de retorno',
    'mudanca': 'Mudança de área',
    'outros': 'Outros',
}


class FrontNoteConflictError(Exception):
    pass


def _unit(value):
    code = str(value or '').strip().upper()
    if code not in UNIT_CODES:
        raise ValueError('Unidade inválida.')
    return code


# Valida e normaliza a frente; implementação única em services.front_identifiers.
_front_key = validated_position_front_key


def _safe_front_key(value):
    """Chave da frente para comparação; linhas com identificação fora do padrão
    da posição oficial são ignoradas em vez de bloquear a unidade inteira."""
    try:
        return _front_key(value)
    except ValueError:
        return None


def initialize_front_notes(conn):
    # A migração é aditiva e executada na conexão operacional, sem mexer nas unidades.
    conn.execute('''
        CREATE TABLE IF NOT EXISTS field_front_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          unit_code TEXT NOT NULL,
          front_key TEXT NOT NULL,
          front_label TEXT NOT NULL,
          sector_snapshot TEXT NOT NULL,
          shift_code TEXT NOT NULL,
          kind TEXT NOT NULL,
          note TEXT NOT NULL,
          author_user_id INTEGER NOT NULL,
          author_name TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
    ''')
    conn.execute('''
        CREATE INDEX IF NOT EXISTS ix_field_front_notes_unit_front_id
        ON field_front_notes(unit_code, front_key, id DESC)
    ''')
    conn.execute('CREATE INDEX IF NOT EXISTS ix_field_front_notes_unit_time ON field_front_notes(unit_code, created_at, id)')
    columns = {row[1] for row in conn.execute('PRAGMA table_info(field_front_notes)')}
    for name, definition in (
        ('highlighted', 'INTEGER NOT NULL DEFAULT 1'),
        ('resolved_at', 'INTEGER'),
        ('resolved_by', 'INTEGER'),
        ('work_date', "TEXT NOT NULL DEFAULT ''"),
        ('replaces_previous', 'INTEGER NOT NULL DEFAULT 0'),
    ):
        if name not in columns:
            conn.execute(f'ALTER TABLE field_front_notes ADD COLUMN {name} {definition}')
    for row in conn.execute("SELECT id,created_at,shift_code,work_date FROM field_front_notes WHERE work_date='' OR shift_code NOT IN ('A','B','C')").fetchall():
        period = shift_at(row[1])
        conn.execute('UPDATE field_front_notes SET work_date=?,shift_code=? WHERE id=?',
                     (row[3] or period['work_date'], row[2] if row[2] in ('A', 'B', 'C') else period['shift'], row[0]))
    conn.execute('''
        CREATE INDEX IF NOT EXISTS ix_field_front_notes_replacements
        ON field_front_notes(unit_code, front_key, id DESC) WHERE replaces_previous=1
    ''')


def _authorize(conn, actor, action):
    user = conn.execute('SELECT name,role,is_active FROM auth.users WHERE id=?', (actor['id'],)).fetchone()
    if not user or not user['is_active'] or not module_access_from_conn(
        conn, int(actor['id']), role=user['role']
    )['dashboard'][action]:
        raise PermissionError('Sem permissão para acompanhar as frentes de campo.')
    return user


def _item(row):
    return {
        'id': row['id'], 'unit': row['unit_code'], 'front': row['front_label'],
        'front_key': row['front_key'], 'sector': row['sector_snapshot'],
        'shift': row['shift_code'], 'kind': row['kind'],
        'work_date': row['work_date'],
        'kind_label': NOTE_KINDS.get(row['kind'], row['kind']),
        'text': row['note'], 'author': row['author_name'],
        'created_at': row['created_at'],
        'highlighted': bool(row['highlighted']),
        'resolved_at': row['resolved_at'],
    }


def _visible_note_rows(conn, code, *, key=None, before=None, since=None, after_id=0):
    # Um salvamento substitui o texto exibido, inclusive quando o usuário limpa o campo.
    return conn.execute('''
        WITH replacements AS (
            SELECT front_key, MAX(id) AS id FROM field_front_notes
            WHERE unit_code=:unit AND replaces_previous=1
              AND (:front IS NULL OR front_key=:front) AND (:before IS NULL OR created_at<:before)
            GROUP BY front_key
        )
        SELECT n.* FROM field_front_notes n LEFT JOIN replacements r USING (front_key)
        WHERE n.unit_code=:unit AND (:front IS NULL OR n.front_key=:front)
          AND (:before IS NULL OR n.created_at<:before) AND (:since IS NULL OR n.created_at>=:since)
          AND n.id>:after_id AND (r.id IS NULL OR n.id>=r.id)
        ORDER BY n.front_key, n.id DESC
    ''', {'unit': code, 'front': key, 'before': before, 'since': since, 'after_id': after_id})


def front_notes_summary(unit, actor, *, before=None):
    code = _unit(unit)
    result = {}
    with connection() as conn:
        conn.execute('BEGIN')
        _authorize(conn, actor, 'view')
        for row in _visible_note_rows(conn, code, before=before):
            if not row['note']:
                continue
            key = row['front_key']
            if key not in result:
                result[key] = {
                    'count': 0, 'latest': _item(row), 'texts': [],
                    'highlight_count': 0, 'highlights': [],
                }
            summary = result[key]
            summary['count'] += 1
            summary['texts'].append(row['note'])
            if before is not None or (row['highlighted'] and row['resolved_at'] is None):
                summary['highlight_count'] += 1
                if len(summary['highlights']) < 3:
                    summary['highlights'].append(_item(row))
    return result


def _note_text_state(conn, code, key, *, before=None):
    rows = list(_visible_note_rows(conn, code, key=key, before=before))
    return {'text': '\n\n'.join(row['note'] for row in rows if row['note']),
            'revision': rows[0]['id'] if rows else 0}


def get_front_note_text(unit, front, actor, *, before=None):
    code, key = _unit(unit), _front_key(front)
    with connection() as conn:
        conn.execute('BEGIN')
        _authorize(conn, actor, 'view')
        return _note_text_state(conn, code, key, before=before)


def list_front_notes(unit, front, actor, limit=100, before_id=None, open_only=False, *, before=None):
    code = _unit(unit)
    key = _front_key(front)
    if before_id is not None and (not isinstance(before_id, int) or before_id < 1):
        raise ValueError('Página de histórico inválida.')
    if not isinstance(open_only, bool):
        raise ValueError('Filtro de acontecimentos inválido.')
    with connection() as conn:
        conn.execute('BEGIN')
        _authorize(conn, actor, 'view')
        total = conn.execute('''
          SELECT COUNT(*) FROM field_front_notes WHERE unit_code=? AND front_key=?
          AND (?3=0 OR (highlighted=1 AND resolved_at IS NULL)) AND (?4 IS NULL OR created_at<?4)
        ''', (code, key, int(open_only), before)).fetchone()[0]
        rows = conn.execute('''
          SELECT * FROM field_front_notes
          WHERE unit_code=?1 AND front_key=?2 AND (?3 IS NULL OR id<?3)
          AND (?4=0 OR (highlighted=1 AND resolved_at IS NULL)) AND (?5 IS NULL OR created_at<?5)
          ORDER BY id DESC LIMIT ?6
        ''', (code, key, before_id, int(open_only), before, limit + 1)).fetchall()
    return {'entries': [_item(row) for row in rows[:limit]], 'total': total,
            'next_cursor': rows[limit - 1]['id'] if len(rows) > limit else None}


def front_notes_for_shift(unit, actor, work_date=None, shift=None, after_id=0):
    code = _unit(unit)
    if isinstance(after_id, bool) or not isinstance(after_id, int) or not 0 <= after_id <= 2**63 - 1:
        raise ValueError('Referência dos acontecimentos inválida.')
    if work_date is None and shift is None:
        current = shift_at(int(time.time()))
        work_date, shift = current['work_date'], current['shift']
    start, end = shift_period(work_date, shift)
    with connection() as conn:
        conn.execute('BEGIN')
        _authorize(conn, actor, 'view')
        rows = list(_visible_note_rows(conn, code, before=end, since=start, after_id=after_id))
    # A sugestão usa o texto vigente no corte e elimina duplicatas da mesma frente/setor.
    groups = {}
    notes = [row for row in reversed(rows) if row['note']]
    for row in notes:
        group = groups.setdefault((row['front_key'], row['sector_snapshot']),
                                  {'front': row['front_label'], 'sector': row['sector_snapshot'], 'observations': {}})
        text = row['note'].strip()
        group['observations'].setdefault(' '.join(text.split()).casefold(), text)
    def order(group):
        front = group['front']
        return (0, int(front), group['sector']) if front.isdecimal() else (1, front.casefold(), group['sector'])
    sections = [f"Frente {group['front']} · Setor {group['sector']}\n" +
                '\n\n'.join(group['observations'].values())
                for group in sorted(groups.values(), key=order)]
    return {'unit': code, 'work_date': work_date, 'shift': shift, 'total': len(notes),
            'suggested_text': '\n\n'.join(sections),
            'last_note_id': max((row['id'] for row in rows), default=after_id)}


def append_front_note(payload, actor):
    if not isinstance(payload, dict):
        raise ValueError('Dados do apontamento inválidos.')
    code = _unit(payload.get('unit'))
    key = _front_key(payload.get('front'))
    kind = 'outros'
    note = str(payload.get('text') or '').strip()
    requested_sector = str(payload.get('sector') or '').strip()
    highlighted = payload.get('highlighted', True)
    if not isinstance(highlighted, bool):
        raise ValueError('A opção de destaque deve ser verdadeira ou falsa.')
    if not note or len(note) > 1500:
        raise ValueError('Preencha a observação (até 1.500 caracteres).')
    if any(ord(char) < 32 and char not in '\n\t' for char in note):
        raise ValueError('Descrição contém caracteres inválidos.')

    with connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        user = _authorize(conn, actor, 'edit')
        front = _position_front_label(conn, code, key, requested_sector)
        note_id = _insert_front_note(conn, code, key, front, requested_sector, kind, note,
                                     actor['id'], user['name'], highlighted)
        row = conn.execute('SELECT * FROM field_front_notes WHERE id=?', (note_id,)).fetchone()
    return _item(row)


def _position_front_label(conn, code, key, sector):
    official = conn.execute('SELECT data_json FROM units WHERE code=?', (code,)).fetchone()
    if not official:
        raise ValueError('Unidade não cadastrada.')
    matches = [row for row in json.loads(official['data_json']).get('rows', [])
               if isinstance(row, list) and len(row) >= 2 and _safe_front_key(row[0]) == key]
    if not matches:
        raise ValueError('Frente não encontrada na posição oficial da unidade.')
    selected = next((row for row in matches if str(row[1]).strip() == sector), None)
    if selected is None:
        raise ValueError('O setor desta frente mudou. Atualize a tela antes de registrar.')
    return str(selected[0]).strip()


def _insert_front_note(conn, code, key, front, sector, kind, note, user_id, author, highlighted, *,
                       replaces_previous=False):
    timestamp = int(time.time())
    period = shift_at(timestamp)
    cursor = conn.execute('''
        INSERT INTO field_front_notes (
            unit_code, front_key, front_label, sector_snapshot, shift_code, kind,
            note, author_user_id, author_name, created_at, highlighted, work_date, replaces_previous
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ''', (code, key, front, sector, period['shift'], kind, note, int(user_id), author, timestamp,
          int(highlighted), period['work_date'], int(replaces_previous)))
    return cursor.lastrowid


def save_front_note_text(payload, actor):
    if not isinstance(payload, dict) or not isinstance(payload.get('text'), str):
        raise ValueError('Informe o texto da observação.')
    revision = payload.get('revision')
    if type(revision) is not int or not 0 <= revision <= 2**63 - 1:
        raise ValueError('Versão da observação inválida.')
    code, key = _unit(payload.get('unit')), _front_key(payload.get('front'))
    sector = str(payload.get('sector') or '').strip()
    text = payload['text'].replace('\r\n', '\n').replace('\r', '\n').strip()
    if any(ord(char) < 32 and char not in '\n\t' for char in text):
        raise ValueError('Descrição contém caracteres inválidos.')
    with connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        user = _authorize(conn, actor, 'edit')
        front = _position_front_label(conn, code, key, sector)
        current = _note_text_state(conn, code, key)
        if text == current['text']:
            return current
        if revision != current['revision']:
            raise FrontNoteConflictError('Outro analista alterou a observação. Reabra a frente para consultar o texto mais recente.')
        limit = max(10_000, len(current['text']))
        if len(text) > limit:
            raise ValueError(f'A observação pode ter até {limit:,} caracteres.'.replace(',', '.'))
        note_id = _insert_front_note(conn, code, key, front, sector, 'outros', text,
                                     actor['id'], user['name'], bool(text), replaces_previous=True)
        return {'text': text, 'revision': note_id}


def update_front_note(note_id, payload, actor):
    if not isinstance(payload, dict) or not payload or set(payload) - {'resolved', 'highlighted'}:
        raise ValueError('Atualização do apontamento inválida.')
    if any(not isinstance(value, bool) for value in payload.values()):
        raise ValueError('As opções do apontamento devem ser verdadeiras ou falsas.')
    with connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        _authorize(conn, actor, 'edit')
        row = conn.execute('SELECT * FROM field_front_notes WHERE id=?', (note_id,)).fetchone()
        if not row:
            raise ValueError('Apontamento não encontrado.')
        if 'resolved' in payload:
            conn.execute('UPDATE field_front_notes SET resolved_at=?,resolved_by=? WHERE id=?',
                         (int(time.time()) if payload['resolved'] else None,
                          int(actor['id']) if payload['resolved'] else None, note_id))
        if 'highlighted' in payload:
            conn.execute('UPDATE field_front_notes SET highlighted=? WHERE id=?',
                         (int(payload['highlighted']), note_id))
        row = conn.execute('SELECT * FROM field_front_notes WHERE id=?', (note_id,)).fetchone()
    return _item(row)
