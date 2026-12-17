// Categorias operacionais da Produção Agrícola. Cada grupo cadastrado herda
// a cor do seu style_key. A legenda da troca de turno usa estas categorias.
const PRODUCTION_STATUS_GROUPS = [
  { key: 'active', name: 'Em atividade', color: '#76b82a' },
  { key: 'wet', name: 'Solo úmido / mudança / teste', color: '#ffcc00' },
  { key: 'waiting', name: 'Aguardando atividade', color: '#b2b2b2' },
  { key: 'stopped', name: 'Parado / oficina / crítico', color: '#ef7d1a' }
];

