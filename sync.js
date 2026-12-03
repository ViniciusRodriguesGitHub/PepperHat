/* Legacy-document collaboration: merge only fields changed by this session. */
(function (root) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // Firestore sorts map fields. Field order must not turn the same data into a conflict.
  const canonical = value => JSON.stringify(value, (_, item) => object(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  const equal = (a, b) => a === b || canonical(a) === canonical(b);
  const cardColors = [
    {name:'Banana',value:'#f6bf26'}, {name:'Manjericão',value:'#0b8043'},
    {name:'Grafite',value:'#616161'}, {name:'Petróleo',value:'#28768a'},
    {name:'Coral',value:'#d66c51'}, {name:'Chocolate',value:'#795548'}
  ];
  const googleColors = {'1':'#7986cb','2':'#33b679','3':'#8e24aa','4':'#e67c73','5':'#f6bf26','6':'#f4511e','7':'#039be5','8':'#616161','9':'#3f51b5','10':'#0b8043','11':'#d50000'};
  const validColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
  function calendarColor(event, colors = {}) {
    const value = colors[event.colorId]?.background || googleColors[event.colorId];
    return validColor(value) ? value.toLowerCase() : '';
  }
  function cardSurface(card) {
    const color = validColor(card.cardColor) ? card.cardColor : validColor(card.googleCalendarColor) ? card.googleCalendarColor : '';
    if (!color) return '';
    // Only tint the surface. Importance never fades the text on coloured cards.
    const strength = .10 * (card.rating === 0 ? .3 : Math.min(5, Math.max(1, Number(card.rating) || 5)) / 5);
    return '#' + color.slice(1).match(/../g).map(v=>Math.round(255*(1-strength)+parseInt(v,16)*strength).toString(16).padStart(2,'0')).join('');
  }
  function prepareFirestoreData(value, path = 'documento') {
    if (value === undefined) {
      const error = new Error('Valor indefinido em ' + path);
      error.code = 'invalid-argument';
      throw error;
    }
    if (Array.isArray(value)) return Array.from(value,(item,index)=>prepareFirestoreData(item,path+'['+index+']'));
    if (value && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (prototype === null || prototype.constructor?.name === 'Object') {
        return Object.fromEntries(Object.entries(value).filter(([,item])=>item !== undefined).map(([key,item])=>[key,prepareFirestoreData(item,path+'/'+key)]));
      }
    }
    return value;
  }
  function saveErrorMessage(error) {
    if (!error) return '';
    if (error.code === 'conflict') return error.message;
    const code = String(error.code || 'erro-interno').replace(/^firestore\//,'');
    const messages = {
      'invalid-argument':'O salvamento foi recusado por um campo com formato inválido.',
      'permission-denied':'O acesso para salvar este quadro foi recusado. Confira a conta e o modo Pessoal/Colaborativo.',
      'unauthenticated':'Sua sessão de acesso precisa ser renovada. Baixe a cópia pendente antes de entrar novamente.',
      'unavailable':'Não foi possível conectar ao banco de dados. Tente salvar novamente.',
      'deadline-exceeded':'O banco de dados demorou para responder. Tente salvar novamente.',
      'resource-exhausted':'O banco de dados atingiu um limite de uso ou capacidade.',
      'aborted':'A transação não pôde ser concluída. Tente salvar novamente.'
    };
    return `${messages[code] || 'Não foi possível concluir o salvamento.'} Código: ${code}. Suas alterações pendentes foram preservadas nesta sessão.`;
  }
  function isArchived(card) { return !!card.archivedAt || card.columnId === 'arquivados'; }
  function isOverdue(card, now = Date.now()) {
    return !isArchived(card) && !card.completedAt && executionDates(card).some(date=>date.getTime()<now);
  }
  function executionDates(card) {
    const delivery=card.deliveryDate===undefined && !card.googleCalendarEventId ? deadlineDate(card) : deadlineDate({deadlineDate:card.deliveryDate,deadlineTime:card.deliveryTime});
    const action=card.nextAction?.trim() ? deadlineDate({deadlineDate:card.nextActionDate,deadlineTime:card.nextActionTime}) : null;
    return [delivery,action].filter(Boolean);
  }
  function matchesExecution(card, view, now = Date.now()) {
    if(!view || view==='all')return true;
    if(isArchived(card))return false;
    if(view==='completed')return !!card.completedAt;
    if(card.completedAt)return false;
    if(view==='active')return true;
    if(view==='overdue')return isOverdue(card,now);
    if(view==='today')return executionDates(card).some(date=>date.toDateString()===new Date(now).toDateString());
    if(view==='no-next')return !card.nextAction?.trim();
    if(view==='blocked')return !!card.blockedReason?.trim();
    return true;
  }
  function executionError(card) {
    for(const field of ['deliveryDate','deliveryTime','nextAction','nextActionDate','nextActionTime','blockedReason','completedAt','appointmentEndDate','appointmentEndTime'])if(card[field]!==undefined && typeof card[field]!=='string')return 'Campo de execução com formato inválido.';
    for(const [date,time] of [['deliveryDate','deliveryTime'],['nextActionDate','nextActionTime'],['appointmentEndDate','appointmentEndTime']]){
      if((card[date] && !deadlineDate({deadlineDate:card[date],deadlineTime:card[time]})) || (card[time] && !card[date]))return 'Confira as datas e horários de entrega, próxima ação e término do compromisso.';
    }
    if(card.nextActionDate && !card.nextAction?.trim())return 'Descreva a próxima ação antes de definir seu prazo.';
    if(card.completedAt && !Number.isFinite(Date.parse(card.completedAt)))return 'Data de conclusão inválida.';
    if(card.appointmentEndDate){
      const start=deadlineDate({deadlineDate:card.deadlineDate,deadlineTime:card.deadlineTime || '00:00'});
      const end=deadlineDate({deadlineDate:card.appointmentEndDate,deadlineTime:card.appointmentEndTime || '00:00'});
      if(!start || end<start)return 'O término do compromisso deve ser igual ou posterior ao início.';
    }
    return '';
  }
  function archiveCard(card, now = new Date().toISOString()) {
    if (isArchived(card)) return card;
    return {...card, archivedAt:now, archivedFromColumnId:card.columnId, lastUpdated:now};
  }
  function restoreCard(card, board, now = new Date().toISOString()) {
    const active = (board.columnOrder || []).filter(id=>id !== 'arquivados' && board.columns[id]);
    const target = active.includes(card.columnId) ? card.columnId : active.includes(card.archivedFromColumnId) ? card.archivedFromColumnId : active[0];
    if (!target) throw new Error('Crie uma coluna no quadro ativo antes de restaurar o cartão.');
    return {...card, columnId:target, archivedAt:'', archivedFromColumnId:'', lastUpdated:now};
  }
  function preserveArchivedColumns(board, cards) {
    if (!cards.some(card=>isArchived(card) && !board.columns[card.columnId])) return {board,clients:cards};
    const next = {...board, columns:{...board.columns,arquivados:{id:'arquivados',title:'Arquivados',color:'#e8d6b2'}},columnOrder:[...new Set([...(board.columnOrder || []),'arquivados'])]};
    return {board:next, clients:cards.map(card=>isArchived(card) && !board.columns[card.columnId] ? {...card,columnId:'arquivados',archivedFromColumnId:card.archivedFromColumnId || card.columnId} : card)};
  }
  function removeColumn(board, cards, id) {
    const next = {...board,columns:Object.fromEntries(Object.entries(board.columns).filter(([key])=>key !== id)),columnOrder:board.columnOrder.filter(key=>key !== id)};
    return preserveArchivedColumns(next,cards.filter(card=>card.columnId !== id || isArchived(card)));
  }
  const contactFields = ['email','phone','address'];
  function resolveCard(card, customers = []) {
    const customer = card.customerId && customers.find(c => c.id === card.customerId);
    if (!customer) return card;
    const result = { ...card, customerName:customer.name };
    for (const field of contactFields) result[field] = customer[field] || '';
    if (customer.lastUpdated && (!card.lastUpdated || customer.lastUpdated > card.lastUpdated)) result.lastUpdated = customer.lastUpdated;
    return result;
  }
  function linkCustomer(card, customerId, customers) {
    if (customerId && !customers.some(c => c.id === customerId)) throw new Error('Este cliente não está mais disponível no quadro.');
    return { ...card, customerId:customerId || '' };
  }
  function validateCustomer(customer) {
    if (!object(customer) || typeof customer.id !== 'string' || !customer.id || typeof customer.name !== 'string' || !customer.name.trim()) throw new Error('Cliente inválido: nome e identificador são obrigatórios.');
    for (const field of [...contactFields,'createdAt','lastUpdated']) {
      if (customer[field] !== undefined && typeof customer[field] !== 'string') throw new Error('Cliente inválido: ' + field);
    }
    return customer;
  }
  function deadlineDate(card) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(card.deadlineDate || '')) return null;
    const [y, m, d] = card.deadlineDate.split('-').map(Number);
    const time = card.deadlineTime || '23:59';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
    const [h, min] = time.split(':').map(Number);
    const date = new Date(y, m - 1, d, h, min);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
  }
  function validateBackup(data) {
    const fail = field => { throw new Error('Backup inválido: ' + field); };
    // Reject keys that could change object prototypes in legacy merge code.
    JSON.stringify(data, (key, value) => {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) fail('chave não permitida');
      return value;
    });
    if (!object(data) || !object(data.boardState) || !Array.isArray(data.clients)) fail('quadro e lista de cartões');
    const board = data.boardState;
    if (board.googleCalendarId !== undefined && typeof board.googleCalendarId !== 'string') fail('calendário de origem');
    if (board.googleCalendarDays !== undefined && ![30,90,366].includes(board.googleCalendarDays)) fail('período de importação');
    if (!object(board.columns) || !Array.isArray(board.columnOrder)) fail('colunas');
    const strings = list => Array.isArray(list) && list.every(v => typeof v === 'string');
    if(board.googleCalendarIgnored !== undefined && !strings(board.googleCalendarIgnored))fail('eventos ignorados');
    if (!strings(board.columnOrder) || new Set(board.columnOrder).size !== board.columnOrder.length ||
        board.columnOrder.some(id => !Object.hasOwn(board.columns, id)) ||
        Object.keys(board.columns).some(id => !board.columnOrder.includes(id))) fail('ordem das colunas');
    for (const [id, col] of Object.entries(board.columns)) {
      if (!object(col) || typeof col.title !== 'string' || (col.id !== undefined && col.id !== id) ||
          (col.color !== undefined && typeof col.color !== 'string')) fail('coluna ' + id);
    }
    for (const field of ['categories','teamMembers','activityOptions','durationOptions']) {
      if (board[field] !== undefined && !strings(board[field])) fail(field);
    }
    if (board.columnWidths !== undefined && (!object(board.columnWidths) || Object.values(board.columnWidths).some(v => !Number.isFinite(v) || v <= 0))) fail('larguras');
    if (board.columnsLocked !== undefined && typeof board.columnsLocked !== 'boolean') fail('bloqueio de colunas');
    const ids = new Set();
    const customerIds = new Set();
    if (board.customers !== undefined && !Array.isArray(board.customers)) fail('cadastro de clientes');
    for (const customer of board.customers || []) {
      validateCustomer(customer);
      if (customerIds.has(customer.id)) fail('identificadores de clientes');
      customerIds.add(customer.id);
    }
    for (const card of data.clients) {
      if (!object(card) || typeof card.id !== 'string' || !card.id || ids.has(card.id)) fail('identificador de cartão');
      ids.add(card.id);
      if (card.customerId !== undefined && typeof card.customerId !== 'string') fail('vínculo do cliente');
      if (card.customerId && !customerIds.has(card.customerId)) fail('cliente ausente no cartão ' + card.id);
      if (typeof card.name !== 'string' || typeof card.columnId !== 'string' || !Object.hasOwn(board.columns, card.columnId)) fail('nome ou coluna do cartão ' + card.id);
      for (const field of ['email','phone','category','assignedTo','address','activity','deadlineDate','deadlineTime','duration','link','createdAt','lastUpdated','googleCalendarEventId','valueKind','archivedAt','archivedFromColumnId']) {
        if (card[field] !== undefined && typeof card[field] !== 'string') fail(field + ' no cartão ' + card.id);
      }
      const executionProblem=executionError(card);if(executionProblem)fail(executionProblem);
      if (card.rating !== undefined && (!Number.isInteger(card.rating) || card.rating < 0 || card.rating > 5)) fail('importância');
      for (const field of ['cardColor','googleCalendarColor']) if (card[field] !== undefined && card[field] !== '' && !validColor(card[field])) fail('cor do cartão');
      for (const field of ['googleCalendarId','googleCalendarStatus']) if (card[field] !== undefined && typeof card[field] !== 'string') fail('origem do calendário');
      if (card.googleCalendarSource !== undefined && (!object(card.googleCalendarSource) || Object.values(card.googleCalendarSource).some(v=>typeof v !== 'string'))) fail('texto original do calendário');
      if (card.googleCalendarConflicts !== undefined && (!strings(card.googleCalendarConflicts) || card.googleCalendarConflicts.some(v=>!['Nome','Prazo','Endereço','Detalhes','Término'].includes(v)))) fail('divergências do calendário');
      for (const field of ['value','order']) if (card[field] !== undefined && !Number.isFinite(card[field])) fail(field);
      if (card.isPulsing !== undefined && typeof card.isPulsing !== 'boolean') fail('pulso');
      if (card.deadlineDate && !deadlineDate(card)) fail('prazo do cartão ' + card.id);
      if (card.deadlineTime && !card.deadlineDate) fail('horário sem data');
      if (card.notes !== undefined && (!Array.isArray(card.notes) || card.notes.some(n => !object(n) || typeof n.text !== 'string' || (n.id !== undefined && typeof n.id !== 'string') || (n.timestamp !== undefined && typeof n.timestamp !== 'string')))) fail('anotações');
      const detailsNotes=(card.notes || []).filter(n=>n.kind==='google-calendar-description');
      if(detailsNotes.length>1 || detailsNotes.some(n=>n.googleBase!==undefined && typeof n.googleBase!=='string'))fail('detalhes editáveis do calendário');
      const noteIds = (card.notes || []).filter(n => n.id !== undefined).map(n => n.id);
      if (new Set(noteIds).size !== noteIds.length) fail('identificadores de anotações');
    }
    if (data.logs !== undefined && (!Array.isArray(data.logs) || data.logs.some(l => !object(l) || typeof l.id !== 'string'))) fail('histórico');
    const logIds = new Set();
    for (const log of data.logs || []) {
      if (logIds.has(log.id)) fail('identificadores do histórico');
      logIds.add(log.id);
      for (const field of ['timestamp','kind','action','cardName','title']) if (log[field] !== undefined && typeof log[field] !== 'string') fail('histórico: ' + field);
      if (log.changes !== undefined && (!Array.isArray(log.changes) || log.changes.some(ch => !object(ch) || typeof ch.field !== 'string'))) fail('alterações do histórico');
    }
    return data;
  }
  class DraftJournal {
    constructor(storage, scope, id) {
      this.storage = storage;
      this.prefix = 'kanban-pending-v1:' + JSON.stringify(scope) + ':';
      this.baseKey = this.prefix + id + ':' + (root.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2));
      this.key = this.baseKey;
      this.sequence = 0;
    }
    save(items) {
      if (!items.length) { this.storage.removeItem(this.key); return; }
      const previous = this.key;
      const next = this.baseKey + ':' + (++this.sequence);
      // Publish a new immutable revision first. Other tabs only delete old keys.
      this.storage.setItem(next, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items }));
      this.key = next;
      this.storage.removeItem(previous);
    }
    list() {
      const records = [];
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i);
        if (!key?.startsWith(this.prefix)) continue;
        const raw = this.storage.getItem(key);
        let value;
        try { value = JSON.parse(raw); } catch { records.push({key, raw, error:'Cópia ilegível; baixe o arquivo antes de descartar.'}); continue; }
        if (value?.version !== 1 || !Array.isArray(value.items) || value.items.some(item => !object(item) || !object(item.base) || !object(item.desired))) {
          records.push({key, raw, error:'Formato desconhecido; baixe o arquivo antes de descartar.'}); continue;
        }
        if (value.items.length) records.push({ key, raw, updatedAt:value.updatedAt, items:value.items });
      }
      return records;
    }
    remove(record) {
      // Another tab may have updated the same record since the recovery prompt.
      if (this.storage.getItem(record.key) !== record.raw) return false;
      this.storage.removeItem(record.key);
      return true;
    }
  }
  function conflict(path) {
    const error = new Error('Não foi possível combinar alterações em ' + path + '. As alterações pendentes continuam nesta sessão.');
    error.code = 'conflict';
    throw error;
  }
  function merge(base, desired, remote, path = 'quadro') {
    if (equal(base, desired)) return remote;
    if (equal(base, remote) || equal(desired, remote)) return desired;
    // Timestamps describe edits; they must not conflict when two other fields merge.
    if (path.endsWith('/lastUpdated')) return desired > remote ? desired : remote;
    if (Array.isArray(base) && Array.isArray(desired) && Array.isArray(remote) &&
        [...base, ...desired, ...remote].every(item => object(item) && typeof item.id === 'string')) {
      const b = new Map(base.map(item => [item.id, item]));
      const d = new Map(desired.map(item => [item.id, item]));
      const r = new Map(remote.map(item => [item.id, item]));
      const result = [];
      for (const id of new Set([...r.keys(), ...d.keys(), ...b.keys()])) {
        const item = merge(b.get(id), d.get(id), r.get(id), path + '/' + id);
        if (item !== undefined) result.push(item);
      }
      return result;
    }
    if (object(base) && object(desired) && object(remote)) {
      const result = {};
      for (const key of new Set([...Object.keys(remote), ...Object.keys(desired), ...Object.keys(base)])) {
        const value = merge(base[key], desired[key], remote[key], path + '/' + key);
        if (value !== undefined) result[key] = value;
      }
      return result;
    }
    return conflict(path);
  }
  function apply(remote, changes) {
    const result = { ...remote };
    for (const { base, desired } of changes) {
      for (const key of Object.keys(desired)) result[key] = merge(base[key], desired[key], result[key], key);
    }
    const removed = Object.keys(remote.board?.columns || {}).filter(id => !result.board?.columns?.[id]);
    if ((result.clients || []).some(card => removed.includes(card.columnId))) conflict('coluna com novos cartões');
    const previousCards = new Map((remote.clients || []).map(card=>[card.id,card]));
    if (result.board?.columns && (result.clients || []).some(card=>!Object.hasOwn(result.board.columns,card.columnId) && previousCards.get(card.id)?.columnId !== card.columnId)) conflict('coluna de destino indisponível');
    const mergedCards = new Map((result.clients || []).map(card=>[card.id,card]));
    for (const {base,desired} of changes) {
      if (!Array.isArray(base.clients) || !Array.isArray(desired.clients)) continue;
      const baseCards = new Map(base.clients.map(card=>[card.id,card]));
      if (desired.clients.some(card=>card.archivedAt === '' && !isArchived(card) && isArchived(baseCards.get(card.id) || {}) && isArchived(mergedCards.get(card.id) || {}))) conflict('coluna de restauração indisponível');
    }
    const customerIds = new Set((result.board?.customers || []).map(c => c.id));
    if ((result.clients || []).some(card => card.customerId && !customerIds.has(card.customerId))) conflict('cliente vinculado a cartões');
    return result;
  }
  class SaveQueue {
    constructor({ persist, onState = () => {}, onSaved = () => {}, onChange = () => {}, delay = 400 }) {
      Object.assign(this, { persist, onState, onSaved, onChange, delay });
      this.items = [];
      this.running = false;
      this.error = null;
    }
    enqueue(change) {
      this.items.push(change);
      this.onChange(this.items);
      this.onState(this.error ? 'error' : 'pending', this.error);
      clearTimeout(this.timer);
      if (!this.error) this.timer = setTimeout(() => this.flush(), this.delay);
    }
    async flush() {
      clearTimeout(this.timer);
      if (this.running || !this.items.length) return;
      this.running = true;
      this.error = null;
      try {
        while (this.items.length) {
          const batch = this.items.slice();
          this.onState('saving');
          const saved = await this.persist(batch);
          this.items.splice(0, batch.length);
          this.onChange(this.items);
          if (!this.items.length) this.onSaved(saved);
        }
        this.onState('saved');
      } catch (error) {
        this.error = error;
        this.onState('error', error);
      } finally {
        this.running = false;
      }
    }
    restore(items) {
      if (this.running || this.items.length) throw new Error('Salve as alterações atuais antes de recuperar outra cópia.');
      this.items = items.slice();
      this.onChange(this.items);
      this.onState('pending');
    }
    discard() { clearTimeout(this.timer); this.items = []; this.error = null; this.onChange(this.items); }
  }
  root.KanbanSync = { merge, apply, SaveQueue, deadlineDate, executionDates, matchesExecution, executionError, validateBackup, DraftJournal, resolveCard, linkCustomer, validateCustomer, isArchived, isOverdue, archiveCard, restoreCard, preserveArchivedColumns, removeColumn, prepareFirestoreData, saveErrorMessage, cardColors, calendarColor, cardSurface };
  if (typeof module !== 'undefined') module.exports = root.KanbanSync;
})(typeof window === 'undefined' ? globalThis : window);
