# Arquitetura do backend

Aplicação WSGI pura (sem framework), com SQLite em dois arquivos
(`data/usuarios.db` e `data/dados.db`). O ponto de entrada permanece
`backend/app.py` (`from backend.app import application`), usado pelo
PythonAnywhere e pelo `run.py`.

## Direção das dependências

```
controllers  ──►  services  ──►  (biblioteca padrão)
     │                ▲
     ▼                │
   models  ───────────┘   (models usam serviços puros: turnos, status, frentes)
     │
     ▼
storage / security / constants
```

- `controllers` conhecem HTTP; `models` e `services` não conhecem HTTP.
- `models/constants.py` não importa nada do projeto e pode ser usado por
  qualquer camada.
- `services` são funções puras de leitura/análise (sem banco de dados).
- Imports locais restantes, documentados no código:
  `storage` → `front_notes` (criação da tabela de acompanhamentos) e
  `production` → `module_access` (validação de concessões delegadas).

## `backend/controllers/`

| Módulo | Responsabilidade |
|---|---|
| `application_controller.py` | `application(environ, start_response)`: despachante; chama `init_db()` na importação |
| `http.py` | respostas (`_respond`, `_json`, `_redirect`, `_page`, `_file`), cookies, corpo JSON, multipart, verificação de mesma origem e a classe `Request` |
| `auth.py` | sessão do usuário, cookie de autenticação e limite de tentativas de login |
| `routes/auth.py` | `/login`, `/register`, `/api/auth/*` |
| `routes/users.py` | `/api/users`, acessos por módulo e da Produção |
| `routes/production.py` | `/api/production/*` |
| `routes/field.py` | `/api/front-notes*`, `/api/units*`, `/api/history`, pesagem (`/api/weighings/import`, `/api/weighings/summary`, `/api/weighings/report.xlsx`) e consultas SQL da entrega (`/api/delivery/queries*`) |
| `routes/sacarose.py` | `/api/sacarose` |
| `routes/field_rain.py` | `/api/field-rain*` (Chuva CTT: quadro, lançamento do turno e informativo) |
| `routes/production_rain.py` | `/api/production-rain*` (Chuva da Produção Agrícola, por unidade liberada) |
| `routes/sectors.py` | `/api/sector-base*` |
| `routes/returns.py` | `/api/return-analysis/*` (layouts, solo úmido, análise, PPTX) |
| `routes/reports.py` | `/api/reports/excel/analyze` |
| `routes/pages.py` | `/sem-acesso`, páginas HTML, estáticos (`/css/`, `/js/`, `/assets/`, inclusive subpastas) e o 404 final |

Ordem de avaliação de uma requisição:

1. sessão (cookie) e bloqueio de `POST/PUT/PATCH/DELETE` de outra origem;
2. rotas de autenticação;
3. checagem global `required_permission` (para usuários autenticados);
4. handlers de API por domínio (`ROUTE_HANDLERS`); cada um devolve `None`
   quando a rota não é dele;
5. páginas, estáticos e `Rota não encontrada.` (404).

`Request.guarded()` concentra o padrão `PermissionError` → 403 e
`ValueError`/`TypeError` → 400 com a mensagem da exceção; cada rota informa
exatamente quais exceções trata, mantendo os códigos de status anteriores.

## `backend/models/`

| Módulo | Responsabilidade |
|---|---|
| `constants.py` | unidades, indicadores, perfis, `MAX_SECTOR_LENGTH` |
| `storage.py` | conexões, esquema, migrações e verificação de integridade |
| `security.py` | hash de senha e tokens de sessão |
| `users.py` | usuários, credenciais, sessões e administração de contas |
| `module_access.py` | catálogo de módulos e permissões |
| `production/` | Produção Agrícola, em módulos: `common.py` (normalização), `access.py` (permissões por unidade), `catalog.py` (status, grupos, frentes e base de setores), `responsibilities.py` (escala da equipe), `entries.py` (lançamentos, chuva e resumo do dia) e o pacote `fert/` (fertirrigação do Polo SP; conta em `services/fert_dimensioning.py`): `common.py` (constantes, frota e histórico), `sources.py` (lançamento do dia, O.S. do PIMS da mesma operação 509/524, raio e planos gravados), `overview.py` (painel), `plans.py` (plano do dia e troca de CV só com a mesma recomendação), `week.py` (semana e raio orçado) e `equipment.py` (frota e importação do raio). No navegador: `production-fert.js` (conta, painel e ciclo), `production-fert-week.js`, `production-fert-plan.js` (popup do plano) e `production-fert-fleet.js` (frota e ficha do CV). `production/__init__.py` reexporta os nomes |
| `service_orders.py` | Ordens de Serviço da Produção (base única para as 4 unidades, situação OK / Sem O.S. dos lançamentos) e cadastro de operações. A conferência lê só as O.S. dos setores lançados, sem o detalhe do arquivo |
| `units.py` | posição por unidade, versão, histórico e espelhamento na Sacarose |
| `sectors.py` | base de setores |
| `sacarose.py` | posições da Sacarose |
| `returns.py` | layouts de mudanças de área e apontamentos de solo úmido |
| `front_notes.py` | acompanhamentos por frente |
| `field_rain.py` | Chuva CTT: volume por turno e acumulado de 3 dias por setor; motor comum (`RainScope`) (ver `docs/chuva-ctt.md`) |
| `production_rain.py` | Chuva da Produção Agrícola: mesmo motor, locais dos lançamentos de Frentes e serviços |
| `weighings.py` | pesagem da balança: importação (substitui a base inteira), resumo por unidade/hora e consultas SQL salvas |
| `weighing_report.py` | relatório gerencial da balança em Excel (Resumo, Hora a hora, Turnos, Troca de cana, Frentes) |
| `database.py` | fachada: `init_db()` e reexportação dos nomes acima |

Código novo deve importar do módulo de domínio. `backend.models.database`
(e o antigo `backend.database`) continuam reexportando os nomes para
compatibilidade com scripts e testes.

## `backend/services/`

| Módulo | Responsabilidade |
|---|---|
| `xlsx_reader.py` | leitura XLSX compartilhada, em streaming, com limites por chamador e erro amigável para arquivo corrompido |
| `excel_reports.py` | relatório de produtividade (CSV/XLSX) |
| `sector_base_import.py` | leitura da planilha da base de setores |
| `return_analysis.py` | análise de retornos (XLSX/XLS) |
| `soil_wet_import.py` | leitura dos apontamentos de solo úmido |
| `return_presentation.py` | geração do PPTX |
| `weighing_import.py` | leitura do Excel de pesagem (colunas, instâncias → unidades, horários no fuso local) |
| `xlsx_writer.py` | geração XLSX mínima e genérica (abas, cabeçalho em negrito, números) |
| `front_identifiers.py` | todas as normalizações de identificação de frente (tabela no docstring) |
| `field_status.py`, `operational_shifts.py` | status de campo, turnos e fuso por unidade (`unit_timezone`: Polo MS uma hora a menos) |

## Pesagem da balança (Posição de Campo)

```
Excel do SELECT ──► services/weighing_import ──► models/weighings.import_weighings
                     (fuso local da unidade)       (substitui a base inteira)
                                                          │
                       models/weighings.weighing_summary ◄┘
                       (dia e horas do último SELECT importado, no fuso da unidade)
                          │                │                      │
            painel da unidade e     imagem "Troca de     models/weighing_report
            relatório gerencial      Turno CTT"          (Excel, services/xlsx_writer)
            (static/js/dashboard)  (static/js/reports-export)
```

- O mesmo resumo alimenta a tela, a imagem e o Excel; no navegador, os indicadores por
  unidade e os totais saem de um só lugar (`static/js/core/field-indicators.js`).
- A moagem usa a saída da balança. A entrega multiplica os CVs por 2 e pela densidade da
  hora (3 casas). NRD conta CVs pela guarita (`DT_REG_GUARITA`), PPT pela entrada na
  balança (`HR_ENTRADA_BALANCA`) e o Polo MS conta julietas ÷ 2 pelo `HR_GUARITA`.
  Só na NRD (instância 204) o `DT_REG_GUARITA` do SELECT é o `A.DT_REG_GUARITA` (o mesmo da
  aba "Select chegada" da planilha da NRD); PPT, RBR e PST seguem com `HR_GUARITA`. Na
  importação, se a NRD vier sem a coluna ou com ela igual ao `HR_ENTRADA_PATIO` em todas as
  cargas (SELECT antigo), aparece um aviso.
  Hora sem moagem fica sem densidade e com entrega 0.
  A projeção usa a média das horas fechadas × 24. NRD usa a média das taxas dos turnos
  com horas fechadas × 24 e inclui no estoque as cargas em aberto dos dias anteriores
  presentes no arquivo. Com `DT_EXTRACAO`, o corte é a última hora cheia da extração.
  Na troca de cana, o ATR entra na média da unidade que recebeu a cana.
  ATR da unidade: ATR de cada frente (cargas com ATR) ponderado pelo total processado da frente.
- Frentes do CTT em lista (uma linha por frente): o clique abre o popup de detalhes, que concentra
  tudo da frente — dados (setor, ATR e situação, salvos pelo mesmo caminho do Preencher), pontos e
  observações e equipamentos. Na linha aparecem os pontos em aberto e só os equipamentos em
  manutenção (o mouse mostra o problema; o clique abre o detalhe do equipamento).
- Equipamentos das frentes (`backend/models/front_equipment.py`; tela em
  `static/js/dashboard/front-equipment.js`): o cadastro (`field_front_equipment`) é feito na tela
  — frota, tipo, frente, implemento acoplado e situação. As O.S. de manutenção vêm do Excel do
  SELECT de abertura de O.S. (`field_equipment_orders`; `services/front_equipment_import.py`:
  `INSTANCIA` e `CD_EQUIPTO`/`FROTA` obrigatórias; número da O.S., descrição, abertura e
  previsão). Cada importação substitui as O.S. das unidades do arquivo e não muda o cadastro;
  equipamento com O.S. aberta aparece em manutenção e volta à situação do cadastro quando a O.S.
  sai do SELECT. O.S. de frota sem cadastro aparece à parte no popup "Equipamentos". Sem SELECT, a
  O.S. pode ser informada no cadastro (situação Manutenção). Permissões: consultar com "ver" e
  alterar com "editar" da Posição de Campo.

## Polo MS (RBR e PST): seção e setor na Posição de Campo

- No Polo MS a seção agrupa vários setores. Na linha da Posição de Campo a 2ª coluna é a **seção**
  (ex.: 67614) e o **setor** vai na 6ª posição: `[frente, seção, cor, situação, ATR, setor]`
  (constante `SECTION_POLE_UNITS` em `models/constants.py`). PPT e NRD continuam com 5 posições.
- Base de Setores sem migração: o par continua gravado como `sector=<seção>`, `section=<setor>`.
- `save_unit` (`_apply_ms_sectors`): setor obrigatório para frente nova ou seção alterada; linha
  antiga sem setor herda o setor escolhido na Sacarose (ou segue aceita se nada mudou). Par fora da
  Base de Setores é cadastrado automaticamente com a fazenda de outro setor da mesma seção; seção sem
  cadastro usa a fazenda informada no popup (`sector_farms`, não gravado na unidade).
- A Sacarose espelha o setor (`sacarose_positions.section`) e devolve o setor ao sincronizar.
- Telas: popup de preencher com o layout de sempre, a coluna "Seção" e a coluna nova "Setor"
  (inserida pelo JS só no Polo MS; no celular, Frente/Seção/Setor na primeira linha). Seção nova na
  Base de Setores ganha uma linha logo abaixo da frente para a fazenda. Cartão e detalhes da frente
  com Seção e Setor; Chuva CTT/Produção exibe "Seção / Setor" (ex.: 67614 / 1).
- Emissões do Polo MS mostram **só a seção**; o setor não é emitido (serve apenas para comparar
  os acumulados da chuva, já que a mesma seção pode ter várias frentes). Imagem CTT: coluna "SEÇÃO";
  Sacarose: colunas Frente | Seção | Fazenda; Chuva CTT/Produção: coluna "SEÇÃO" (ex.: 67614).

## Compatibilidade mantida

- `backend/app.py`, `backend/database.py` e `backend/security.py` continuam
  como caminhos de importação estáveis.
- Os antigos atalhos `backend/excel_reports.py`, `backend/return_analysis.py`
  e `backend/sector_base_import.py` foram removidos (não eram importados);
  use `backend.services.<módulo>`.
