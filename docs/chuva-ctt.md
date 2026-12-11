# Chuva CTT

Módulo do CTT (menu CTT, abaixo de Sacarose) em `/ctt/chuva`, com o informativo emitido
na Emissão Global ("Emitir Chuva CTT").

## O que é lançado

- Só o **volume de chuva (mm)** por turno (A, B e C, horário de Brasília).
- As frentes vêm da **Posição de Campo** da unidade (filtro de unidade do menu); o setor é o
  da frente na posição e a fazenda vem da **Base de Setores**.
- A **Usina** é um local fixo de cada unidade ("Cocal <unidade>"); seu setor é informado no
  popup e sugerido nos lançamentos seguintes.
- Em branco = 0 mm. Relançar o mesmo turno substitui o lançamento anterior.
- Não é possível lançar turno que ainda não começou. Limite de 500 mm por local e turno.

## Regras do informativo

- Turno de referência: o último turno lançado nos últimos 3 dias; sem lançamento, o turno atual.
- Colunas: os turnos do dia de referência até ele (A: só TA; B: TA e TB; C: TA, TB e TC). O
  turno de referência fica destacado; turno seguinte nunca aparece.
- Emissão da unidade: botão "Emitir imagem da unidade" na tela, no dia e turno do filtro.
- Acumulado: os **3 dias completos anteriores** ao dia de referência (turnos A, B e C). O dia
  atual não entra: com referência em 10/12 TB, soma 07/12, 08/12 e 09/12; o dia 10 entra no
  dia seguinte.
- Na tela, os dias anteriores aparecem só com o total do dia; clicar no dia mostra os turnos.
- A chuva é do **setor**: cada frente mostra a chuva lançada no setor em que está agora na
  Posição de Campo. Mudou o setor lá, mudam na hora setor, fazenda, turnos e acumulado; setor
  sem chuva lançada nos 3 dias anteriores fica com acumulado zerado. Dois locais no mesmo setor
  e turno: vale o maior volume. A chuva do setor antigo continua no histórico (nada é apagado).
- NRD: frentes 13–22 aparecem como Equipe 3–12 (como no modelo); a chave gravada continua a
  da Posição de Campo.
- Unidade sem frentes na Posição de Campo aparece como **ENTRESSAFRA**.
- Os lançamentos não são apagados: escolha a data e o turno de referência na tela para ver o
  histórico.

## Arquivos

| Camada | Arquivo |
| --- | --- |
| Tabela | `field_rain_records` (`backend/models/storage.py`, `FIELD_RAIN_RECORDS_SQL`) |
| Modelo | `backend/models/field_rain.py` |
| Rotas | `backend/controllers/routes/field_rain.py`: `GET /api/field-rain`, `GET /api/field-rain/report`, `GET/PUT /api/field-rain/shift` |
| Permissão | módulo `field_rain` (Consultar/Editar) em `module_access.py`; novo módulo começa negado. O informativo também é liberado pela Emissão Global |
| Tela | `templates/chuva.html`, `static/css/pages/chuva.css` (+ `.dark.css`), `static/js/chuva/chuva.js` |
| Compartilhado | `static/js/core/field-rain.js` (tela e imagem) |
| Imagem | `static/js/reports-export/rain-export.js`, card em `templates/emissao.html`, evento em `static/js/emissao/emissao.js` |
| Testes | `tests/test_field_rain.py`, `tests/test_field_rain.js` |
