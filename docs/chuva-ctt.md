# Chuva CTT

Módulo do CTT (menu CTT, abaixo de Sacarose) em `/ctt/chuva`, com o informativo emitido
na Emissão Global ("Emitir Chuva CTT").

## O que é lançado

- Só o **volume de chuva (mm)** por turno (A, B e C, horário de Brasília).
- As frentes vêm da **Posição de Campo** da unidade (filtro de unidade do menu); o setor é o
  da frente na posição e a fazenda vem da **Base de Setores**.
- A **Usina** é um local fixo de cada unidade ("Cocal <unidade>"), **sem setor** (nem no popup, nem
  na imagem). A chuva da Usina é sempre a dos lançamentos da própria Usina, inclusive os antigos
  gravados com algum setor, e não é dividida com frentes.
- Setor sem fazenda na Base de Setores: o aviso (tela e popup de lançamento) tem o botão "Cadastrar
  setor", que abre um popup pequeno e grava direto na Base de Setores (`POST /api/sector-base`,
  permissão de edição de Cadastro de Setores; sem ela, o botão leva à página de setores). Polo SP:
  setor pronto, seção opcional e fazenda; Polo MS: seção e setor prontos e fazenda. Ao salvar, a tela
  e o popup de lançamento são atualizados sem perder os volumes digitados.
- Em branco = 0 mm. Relançar o mesmo turno atualiza a medição do setor. Ao mudar de setor, a
  medição do setor anterior fica no histórico. Se os volumes ou setores mudarem após abrir o
  popup, o salvamento pede para reabrir o lançamento.
- Não é possível lançar turno que ainda não começou. Limite de 500 mm por local e turno.

## Regras do informativo

- Turno de referência: o último turno lançado nos últimos 3 dias; sem lançamento, o turno atual.
- Colunas: mostram valores do dia até o turno de referência (A: TA; B: TA e TB; C: TA, TB e TC).
  A tela exibe as colunas até a referência. Na imagem, as células dos turnos seguintes ficam vazias.
- Emissão da unidade: botão "Emitir imagem da unidade" na tela, no dia e turno do filtro.
- A legenda da imagem usa os horários de referência do modelo por polo (A/B/C). No SP,
  06h00/15h00/23h00. No MS, 05h00/14h00/22h00.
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

### Polo MS (RBR e PST): seção + setor no CTT

- No Polo MS a seção agrupa vários setores, então a chuva é do **par seção + setor**, exibido como
  "Seção / Setor" (ex.: `67614 / 1`): frentes no mesmo par têm o mesmo volume; setor diferente é outro local.
- Frente, seção e setor vêm da Posição de Campo (popup de preencher do Polo MS; ver
  `docs/arquitetura.md`). Dados antigos sem setor usam o escolhido na Sacarose.
- Na imagem (informativo) aparece só a seção, na coluna "SEÇÃO"; o setor fica só na tela e na comparação.
- Setor obrigatório: frente sem setor gera alerta na tela e no popup, e o lançamento do turno fica
  bloqueado até preencher o setor na Posição de Campo.
- Lançamentos anteriores à regra (gravados só com a seção) valem só para a própria frente, no par
  seção/setor atual dela, e não entram na checagem de inconsistência.
- PPT e NRD continuam por setor.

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

## Chuva da Produção Agrícola (`/producao/chuva`)

Mesmo motor e mesmas regras da Chuva CTT (`RainScope` em `backend/models/field_rain.py`), com dados
separados (`production_rain_records`) e sem Usina.
- **Pontos fixos de chuva** são cadastrados nos Cadastros da Produção por quem tem
  configuração global e permissão de editar a chuva. A aba **Pontos fixos de chuva** lista os pontos de
  todas as unidades liberadas. O cadastro pede nome e unidade. A ação **Editar** permite renomear, ativar
  ou desativar um ponto. Os pontos ativos aparecem na tabela de Chuva e no lançamento da própria
  unidade, inclusive antes da primeira medição. O popup **Atualização de Status Operacional** exibe
  os pontos da unidade e a chuva registrada no turno atual para consulta.
- Os pontos aparecem acima das frentes na tabela de Chuva, no lançamento e na imagem de cada
  unidade. O filtro de grupo da tabela e do lançamento mantém os pontos visíveis. O volume é
  gravado pelo identificador do ponto.
  Deixar o volume do ponto em branco preserva a medição existente. O ponto inativo fica disponível
  para consulta de um turno anterior com medição e para reativação no cadastro.
- Filtro **Grupo** (ao lado do Turno, só na Produção): Todos ou um grupo de produção. Com um grupo,
  a tela e o lançamento mostram só as frentes dele e o salvamento grava só elas (os outros grupos do
  turno continuam); cada analista lança o seu grupo. Setor com volume já lançado por outro grupo vem
  preenchido no popup e não aceita valor diferente. A escolha fica lembrada no navegador. As imagens
  continuam com todas as frentes.
- Situação da frente (bolinha): a do lançamento de Frentes e serviços.
- Frente removida em Frentes e serviços (item desativado) sai da chuva: não aparece na tela nem no
  lançamento. Os lançamentos de chuva dela ficam na base; só contam no setor quando nenhuma frente
  ativa lançou aquele setor no turno, e relançar o turno não os apaga nem é bloqueado por eles.
- Chuva em Frentes e serviços: a planilha ("Adicionar frente") tem a coluna **Chuva (mm)** e o
  popup de frente o campo **Chuva no turno atual (mm)**. Opcional (em branco não lança), grava no
  turno atual, no setor da linha (Polo MS: par seção/setor), para quem preenche frentes. Mesma regra
  do setor: não aceita valor diferente do que outra frente ativa já lançou no setor e turno. Só para
  as frentes do dia do turno atual (`record_entry_rain` em `models/production_rain.py`).

- Menu Produção Agrícola, abaixo de Frentes e serviços. Área `production_rain` (Consultar/Editar) na
  tela de Usuários; começa negada e respeita as unidades liberadas na Produção Agrícola.
- Locais: frentes ativas da unidade nos setores lançados em Frentes e serviços no dia de referência;
  sem lançamento no dia, o mais recente da frente nos 3 dias anteriores. Uma frente em vários
  setores gera uma linha por setor (chave `<id da frente>@<setor>`).
- A chuva é do setor: frentes no mesmo setor mostram o mesmo volume e o mesmo acumulado. Volumes
  diferentes no mesmo setor e turno geram alerta de inconsistência (popup, ao salvar e na tela) —
  regra que vale também para a Chuva CTT.
- Imagem: "Emitir imagem da unidade" na tela e card "Chuva Produção" na Emissão Global (unidades
  liberadas para a conta). Unidade sem frentes lançadas: ficha "SEM FRENTES".
- Arquivos: `backend/models/production_rain.py`, `backend/controllers/routes/production_rain.py`
  (`/api/production-rain*`), `templates/chuva.html` (a mesma tela), `tests/test_production_rain.py`.

### Polo MS (RBR e PST): seção + setor

- Na Produção do Polo MS o local de medição é o **par seção + setor** do lançamento
  (exibido "Seção / Setor", ex.: `67614 / 1`). Só dividem o mesmo volume as frentes no mesmo par.
- Lançamentos sem seção não entram na chuva do Polo MS.
- A fazenda vem da Base de Setores pelo par setor/seção.
- Tela e popup exibem a coluna "Seção / Setor"; a imagem mostra só a seção. PPT e NRD continuam por setor; no CTT o Polo MS segue a mesma regra (ver acima).
