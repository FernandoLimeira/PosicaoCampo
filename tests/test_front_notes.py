import tempfile
import unittest
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from backend import config
from backend.models import database as db, front_notes as notes, storage


class FrontNotesTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        for key, value in {'DATA_DIR': root, 'AUTH_DB_PATH': root / 'usuarios.db',
                           'OPERATIONS_DB_PATH': root / 'dados.db', 'LEGACY_DB_PATH': root / 'legacy.db'}.items():
            setting = patch.object(config, key, value)
            setting.start()
            self.addCleanup(setting.stop)
        db.init_db()
        self.admin = db.create_or_update_admin('Admin', 'Admin-password-42')
        self.analyst = db.create_user('Analista', 'Analyst-password-42')
        db.initialize_units([
            {'code': code, 'name': definition['name'], 'rows': [
                ['01', '101', 'green', 'EM ATIVIDADE', ''], ['02', '102', 'yellow', 'SOLO ÚMIDO', '']],
             'metrics': [], 'rain': []} for code, definition in db.UNIT_DEFINITIONS.items()
        ], self.admin['id'])

    def add(self, text='Aguardar liberação da área', actor=None, **values):
        return notes.append_front_note({'unit': 'PPT', 'front': '01', 'sector': '101',
                                        'text': text, **values}, actor or self.analyst)

    def test_shared_highlights_keep_multiple_points_and_preserve_official_position(self):
        before = db.list_units_payload()
        first = self.add('Manutenção em andamento')
        self.add('Retorno previsto para 15h', actor=self.admin)
        self.add('Aguardando transbordo')
        self.add('Conferir acesso à área')
        self.add('Anotação complementar', highlighted=False)
        summary = notes.front_notes_summary('PPT', self.analyst)['1']
        self.assertEqual((summary['count'], summary['highlight_count']), (5, 4))
        self.assertEqual(len(summary['highlights']), 3)
        self.assertEqual(summary['latest']['text'], 'Anotação complementar')
        self.assertNotIn('Anotação complementar', [entry['text'] for entry in summary['highlights']])
        notes.update_front_note(first['id'], {'resolved': True}, self.admin)
        summary = notes.front_notes_summary('PPT', self.analyst)['1']
        self.assertEqual(summary['highlight_count'], 3)
        self.assertEqual(summary['texts'], [
            'Anotação complementar', 'Conferir acesso à área', 'Aguardando transbordo',
            'Retorno previsto para 15h', 'Manutenção em andamento',
        ])
        history = notes.list_front_notes('PPT', '1', self.analyst)
        self.assertEqual(history['total'], 5)
        collected = []
        cursor = None
        while True:
            page = notes.list_front_notes('PPT', '1', self.analyst, limit=2, before_id=cursor)
            collected.extend(entry['id'] for entry in page['entries'])
            cursor = page['next_cursor']
            if cursor is None:
                break
        self.assertEqual(collected, [entry['id'] for entry in history['entries']])
        self.assertTrue(next(entry for entry in history['entries'] if entry['id'] == first['id'])['resolved_at'])
        notes.update_front_note(first['id'], {'resolved': False}, self.admin)
        self.assertEqual(notes.front_notes_summary('PPT', self.analyst)['1']['highlight_count'], 4)
        self.assertEqual(db.list_units_payload(), before)

    def test_open_summary_filters_before_pagination_and_keeps_full_history(self):
        first = self.add('Acesso em avaliação')
        completed = self.add('Manutenção concluída')
        notes.update_front_note(completed['id'], {'resolved': True}, self.admin)
        self.add('Somente no histórico', highlighted=False)
        self.add('Outra unidade', unit='NRD')
        second = self.add('Aguardando pipa')
        last = self.add('Previsão de liberação')
        page = notes.list_front_notes('PPT', '01', self.analyst, limit=2, open_only=True)
        self.assertEqual(page['total'], 3)
        self.assertEqual([entry['id'] for entry in page['entries']], [last['id'], second['id']])
        remaining = notes.list_front_notes('PPT', '1', self.analyst, limit=2,
                                           before_id=page['next_cursor'], open_only=True)
        self.assertEqual([entry['id'] for entry in remaining['entries']], [first['id']])
        self.assertIsNone(remaining['next_cursor'])
        self.assertEqual(notes.list_front_notes('PPT', '1', self.analyst)['total'], 5)
        with self.assertRaises(ValueError):
            notes.list_front_notes('PPT', '1', self.analyst, open_only='true')

    def test_units_and_fronts_are_isolated_and_stale_sector_is_rejected(self):
        cutoff = 1795046400
        with patch.object(notes.time, 'time', return_value=cutoff - 1):
            self.add('Somente PPT')
            self.add('Somente NRD', unit='NRD')
        with patch.object(notes.time, 'time', return_value=cutoff):
            self.add('Outra frente', front='02', sector='102')
        self.assertEqual(notes.list_front_notes('NRD', '1', self.analyst)['entries'][0]['text'], 'Somente NRD')
        self.assertEqual(notes.list_front_notes('PPT', '2', self.analyst)['entries'][0]['text'], 'Outra frente')
        summary = notes.front_notes_summary('PPT', self.analyst)
        self.assertEqual({key: front['texts'] for key, front in summary.items()},
                         {'1': ['Somente PPT'], '2': ['Outra frente']})
        historical = notes.front_notes_summary('PPT', self.analyst, before=cutoff)
        self.assertEqual({key: front['texts'] for key, front in historical.items()}, {'1': ['Somente PPT']})
        with self.assertRaisesRegex(ValueError, 'setor desta frente mudou'):
            self.add(sector='999')
        with self.assertRaisesRegex(ValueError, 'Frente não encontrada'):
            self.add(front='99')
        self.assertEqual(notes.list_front_notes('PPT', '01', self.analyst)['total'], 1)

    def test_permissions_are_checked_against_database_and_inputs_are_validated(self):
        entry = self.add()
        for payload in ({'resolved': 'false'}, {'highlighted': 1}, {'text': 'alterado'}, {}):
            with self.assertRaises(ValueError):
                notes.update_front_note(entry['id'], payload, self.analyst)
        for values in ({'text': ''}, {'text': 'x' * 1501}, {'text': '\x00'}, {'highlighted': 'true'}):
            with self.assertRaises(ValueError):
                self.add(**values)
        with storage.auth_connection() as conn:
            # Usuários sem configuração recebem o acesso legado explícito; aqui ele é rebaixado.
            conn.execute('INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at) VALUES (?,?,?,?,?) '
                         'ON CONFLICT(user_id,module_key) DO UPDATE SET can_view=excluded.can_view,can_fill=excluded.can_fill',
                         (self.analyst['id'], 'dashboard', 1, 0, 1))
        fake_admin = {**self.analyst, 'role': 'admin'}
        self.assertEqual(notes.list_front_notes('PPT', '01', fake_admin)['total'], 1)
        with self.assertRaises(PermissionError):
            self.add(actor=fake_admin)
        with self.assertRaises(PermissionError):
            notes.update_front_note(entry['id'], {'resolved': True}, fake_admin)
        with storage.auth_connection() as conn:
            conn.execute('UPDATE user_module_permissions SET can_view=0 WHERE user_id=?', (self.analyst['id'],))
        with self.assertRaises(PermissionError):
            notes.front_notes_summary('PPT', fake_admin)

    def test_concurrent_analysts_do_not_overwrite_each_other(self):
        barrier = Barrier(4)
        def write(index):
            barrier.wait(timeout=10)
            return self.add(f'Ponto {index}', actor=self.admin if index % 2 else self.analyst)
        with ThreadPoolExecutor(max_workers=4) as pool:
            entries = list(pool.map(write, range(4)))
        self.assertEqual(len({entry['id'] for entry in entries}), 4)
        history = notes.list_front_notes('PPT', '01', self.analyst)
        self.assertEqual({entry['text'] for entry in history['entries']}, {f'Ponto {index}' for index in range(4)})
        self.assertEqual(notes.front_notes_summary('PPT', self.analyst)['1']['highlight_count'], 4)

    def test_existing_notes_gain_new_fields_without_losing_history(self):
        entry = self.add('Registro existente')
        with storage.connection() as conn:
            for column in ('highlighted', 'resolved_at', 'resolved_by', 'work_date'):
                conn.execute(f'ALTER TABLE field_front_notes DROP COLUMN {column}')
            conn.execute("UPDATE field_front_notes SET shift_code=''")
        for _ in range(2):
            db.init_db()
            history = notes.list_front_notes('PPT', '1', self.analyst)
            self.assertEqual(history['total'], 1)
            self.assertEqual(history['entries'][0]['id'], entry['id'])
            self.assertTrue(history['entries'][0]['highlighted'])
            self.assertIsNone(history['entries'][0]['resolved_at'])
            from backend.services.operational_shifts import shift_at
            expected = shift_at(entry['created_at'])
            self.assertEqual(history['entries'][0]['shift'], expected['shift'])
            self.assertEqual(history['entries'][0]['work_date'], expected['work_date'])

    def test_daily_history_keeps_occurrences_and_original_analyst_after_completion(self):
        first = self.add('Manutenção da frente')
        second = self.add('Previsão de liberação', actor=self.admin, highlighted=False)
        self.add('Acontecimento de outra unidade', unit='NRD')
        notes.update_front_note(first['id'], {'resolved': True}, self.admin)
        history = db.list_history(unit_code='PPT')
        occurrences = [entry for entry in history if entry['kind'] == 'front_note']
        self.assertEqual(len(occurrences), 2)
        self.assertTrue(any(entry['kind'] == 'position' for entry in history))
        self.assertEqual(len({entry['id'] for entry in history}), len(history))
        saved = next(entry for entry in occurrences if entry['id'] == f"front-note:{first['id']}")
        self.assertEqual((saved['front'], saved['sector'], saved['text'], saved['user_name']),
                         ('01', '101', 'Manutenção da frente', 'Analista'))
        self.assertTrue(saved['resolved_at'])
        self.assertEqual(saved['created_at'], first['created_at'])
        self.assertIn(f"front-note:{second['id']}", {entry['id'] for entry in occurrences})
        db.delete_user(self.analyst['id'], self.admin['id'])
        saved = next(entry for entry in db.list_history(unit_code='PPT') if entry['id'] == f"front-note:{first['id']}")
        self.assertEqual(saved['user_name'], 'Analista')

    def test_editable_text_replaces_visible_notes_and_preserves_cutoffs(self):
        first_time = int(datetime.fromisoformat('2026-10-22T07:00:00+00:00').timestamp())
        with patch.object(notes.time, 'time', return_value=first_time):
            self.add('Texto antigo')
            last = self.add('Outro parágrafo')
            self.add('Frente vizinha', front='02', sector='102')
        current = notes.get_front_note_text('PPT', '01', self.analyst)
        self.assertEqual(current, {'text': 'Outro parágrafo\n\nTexto antigo', 'revision': last['id']})
        payload = {'unit': 'PPT', 'front': '1', 'sector': '101', 'revision': last['id'],
                   'text': 'Corrigido\r\nPrevisão atual'}
        with patch.object(notes.time, 'time', return_value=first_time + 1):
            edited = notes.save_front_note_text(payload, self.analyst)
        self.assertEqual(edited['text'], 'Corrigido\nPrevisão atual')
        self.assertEqual(notes.save_front_note_text(payload, self.analyst), edited)
        with self.assertRaises(notes.FrontNoteConflictError):
            notes.save_front_note_text({**payload, 'text': ''}, self.admin)
        self.assertEqual(notes.front_notes_summary('PPT', self.analyst)['1']['texts'], [edited['text']])
        self.assertNotIn('Texto antigo', notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'A')['suggested_text'])

        with patch.object(notes.time, 'time', return_value=first_time + 2):
            cleared = notes.save_front_note_text({**payload, 'revision': edited['revision'], 'text': '  '}, self.admin)
        self.assertEqual(cleared['text'], '')
        self.assertEqual(notes.get_front_note_text('PPT', '1', self.analyst), cleared)
        self.assertEqual(notes.front_notes_summary('PPT', self.analyst)['2']['texts'], ['Frente vizinha'])
        self.assertNotIn('1', notes.front_notes_summary('PPT', self.analyst))
        self.assertEqual(notes.get_front_note_text('PPT', '1', self.analyst, before=first_time + 1), current)
        historical = notes.front_notes_summary('PPT', self.analyst, before=first_time + 2)
        self.assertEqual(historical['1']['texts'], [edited['text']])
        history = db.list_history(unit_code='PPT')
        self.assertTrue(any(entry['text'] == 'Texto antigo' for entry in history))
        self.assertTrue(any(entry['action'] == 'Observação da frente apagada' for entry in history))
        self.assertNotIn('Corrigido', notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'A')['suggested_text'])
        self.add('Novo lançamento pela API anterior')
        self.assertEqual(notes.front_notes_summary('PPT', self.analyst)['1']['texts'], ['Novo lançamento pela API anterior'])

    def test_shift_draft_separates_occurrences_and_only_reviewed_text_updates_image_source(self):
        original = db.list_units_payload()
        def add_at(utc, text, **values):
            timestamp = int(datetime.fromisoformat(utc).timestamp())
            with patch.object(notes.time, 'time', return_value=timestamp):
                return self.add(text, **values)
        add_at('2026-10-22T02:59:59+00:00', 'Turno C do dia anterior')
        first = add_at('2026-10-22T03:00:00+00:00', 'Manutenção da frente', shift='C', work_date='2000-01-01')
        add_at('2026-10-22T10:19:59+00:00', 'manutenção da frente', actor=self.admin, highlighted=False)
        add_at('2026-10-22T10:20:00+00:00', 'Liberação no turno B')
        add_at('2026-10-22T12:00:00+00:00', 'Outra unidade', unit='NRD')
        add_at('2026-10-22T18:40:00+00:00', 'Avaliação no turno C')
        notes.update_front_note(first['id'], {'resolved': True}, self.admin)
        self.assertEqual((first['work_date'], first['shift']), ('2026-10-22', 'A'))
        draft = notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'A')
        self.assertEqual(draft['total'], 2)
        self.assertEqual(draft['suggested_text'], 'Frente 01 · Setor 101\nManutenção da frente')
        self.assertGreaterEqual(draft['last_note_id'], first['id'])
        incremental = notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'A', after_id=draft['last_note_id'])
        self.assertEqual(incremental['total'], 0)
        self.assertEqual(incremental['last_note_id'], draft['last_note_id'])
        added = add_at('2026-10-22T09:00:00+00:00', 'Nova informação do turno A')
        incremental = notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'A', after_id=draft['last_note_id'])
        self.assertEqual(incremental['total'], 1)
        self.assertEqual(incremental['last_note_id'], added['id'])
        self.assertNotIn('Manutenção da frente', incremental['suggested_text'])
        self.assertNotIn('Analista', draft['suggested_text'])
        self.assertIn('Liberação', notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', 'B')['suggested_text'])
        self.assertEqual(db.list_units_payload(), original)
        unit = next(unit for unit in original['units'] if unit['code'] == 'PPT')
        reviewed = {**unit, 'observation': draft['suggested_text'] + '\nEquipe avisada.',
                    'observation_period': {'work_date': draft['work_date'], 'shift': draft['shift'], 'last_note_id': draft['last_note_id']}}
        saved = db.save_unit(reviewed, 0, self.admin['id'])
        self.assertEqual(saved['unit']['observation'], reviewed['observation'])
        self.assertEqual(saved['unit']['observation_period'], reviewed['observation_period'])
        db.init_db()
        persisted = next(item for item in db.list_units_payload()['units'] if item['code'] == 'PPT')
        self.assertEqual(persisted['observation_period'], reviewed['observation_period'])
        position = next(item for item in db.list_history(unit_code='PPT')
                        if item['kind'] == 'position' and item['version'] == saved['meta']['version'])
        self.assertEqual((position['work_date'], position['shift']), ('2026-10-22', 'A'))
        with self.assertRaises(ValueError):
            notes.front_notes_for_shift('PPT', self.analyst, '2026-10-22', None)


if __name__ == '__main__':
    unittest.main()
