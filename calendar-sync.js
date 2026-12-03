/* Read-only Google Calendar -> Kanban. This module has no Calendar write capability. */
(function(root){
  const zone = 'America/Sao_Paulo';
  const fields = 'items(id,summary,description,location,start,end,colorId,status,etag,updated,htmlLink),nextPageToken,nextSyncToken';
  const fingerprint=value=>JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
  function boundary(value = {}) {
    if (value.date) return {date:value.date,time:''};
    if (!value.dateTime || !Number.isFinite(Date.parse(value.dateTime))) return {date:'',time:''};
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value.dateTime)).map(p=>[p.type,p.value]));
    return {date:`${p.year}-${p.month}-${p.day}`,time:`${p.hour}:${p.minute}`};
  }
  const importDays=value=>[30,90,366].includes(value)?value:366;
  function readError(error) {
    const code=Number(error?.status || error?.result?.error?.code || 0);
    const reason=error?.result?.error?.errors?.[0]?.reason || '';
    if(code===401)return {pause:true,auth:true,message:'Sessão Google expirada. Conecte novamente; cartões preservados.'};
    if(code===429 || (code===403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(reason)))return {pause:false,message:'Limite de consultas do Google atingido. Nova tentativa com espera progressiva; cartões preservados.'};
    if(code===403 || code===404)return {pause:true,message:'Sem acesso ao calendário. Confira o ID e as permissões e tente novamente; cartões preservados.'};
    if(code===400)return {pause:true,message:'O Google recusou a consulta. Confira a configuração e tente novamente; cartões preservados.'};
    return {pause:false,message:'Falha ao ler o Google. Nova tentativa com espera progressiva; cartões preservados.'};
  }
  function source(event, colors, previous = {}) {
    if (event.status === 'cancelled' || event.status === 'unavailable') return {...previous,status:event.status};
    const start = boundary(event.start),end = boundary(event.end);
    return {name:typeof event.summary === 'string' && event.summary ? event.summary : 'Sem nome',
      originalTitle:typeof event.summary === 'string' ? event.summary : '',
      deadlineDate:start.date,deadlineTime:start.time,endDate:end.date,endTime:end.time,
      description:typeof event.description === 'string' ? event.description : '',
      location:typeof event.location === 'string' ? event.location : '',
      color:root.KanbanSync.calendarColor(event,colors),status:event.status || 'confirmed'};
  }
  function editableDetails(card) {
    if (!card.googleCalendarSource || (card.notes || []).some(n=>n.kind==='google-calendar-description')) return card;
    const text=card.googleCalendarSource.description || '';
    return {...card,notes:[...(card.notes || []),{kind:'google-calendar-description',text,googleBase:text}]};
  }
  function resolveDetails(card, useGoogle) {
    card=editableDetails(card);
    const text=card.googleCalendarSource?.description || '';
    return {...card,notes:(card.notes || []).map(n=>n.kind==='google-calendar-description'
      ? {...n,text:useGoogle ? text : n.text,googleBase:text} : n),
      googleCalendarConflicts:(card.googleCalendarConflicts || []).filter(c=>c!=='Detalhes')};
  }
  function mergeSource(card, next, baseline = card, force = false) {
    if(next.status!=='cancelled' && next.status!=='unavailable')card=editableDetails(card);
    const old = card.googleCalendarSource || baseline;
    const conflicts = [];
    const result = {...card,googleCalendarSource:next,googleCalendarStatus:next.status};
    if (next.status === 'cancelled' || next.status === 'unavailable') return {...result,googleCalendarConflicts:[]};
    if (force || card.name === old.name || card.name === next.name) result.name = next.name;
    else conflicts.push('Nome');
    const sameDeadline = obj => (card.deadlineDate || '') === (obj.deadlineDate || '') && (card.deadlineTime || '') === (obj.deadlineTime || '');
    if (force || sameDeadline(old) || sameDeadline(next)) {
      result.deadlineDate = next.deadlineDate;result.deadlineTime = next.deadlineTime;
    } else conflicts.push('Prazo');
    const endDate=card.appointmentEndDate ?? old.endDate ?? '';
    const endTime=card.appointmentEndTime ?? old.endTime ?? '';
    if(force || (endDate===(old.endDate || '') && endTime===(old.endTime || '')) || (endDate===(next.endDate || '') && endTime===(next.endTime || ''))){
      result.appointmentEndDate=next.endDate || '';result.appointmentEndTime=next.endTime || '';
    }else conflicts.push('Término');
    const locationChanged=card.googleCalendarSource ? next.location!==old.location : !!next.location;
    if(!card.customerId && (locationChanged || card.googleCalendarConflicts?.includes('Endereço'))){
      const oldAddress=card.googleCalendarSource ? old.location : baseline.address;
      if(force || (card.address || '')===(oldAddress || '') || (card.address || '')===next.location)result.address=next.location;
      else conflicts.push('Endereço');
    }
    result.googleCalendarColor = next.color;
    // Keep the description's common base until the user resolves a real divergence.
    const withDetails=editableDetails(result);
    result.notes=(withDetails.notes || []).map(n=>{
      if(n.kind!=='google-calendar-description')return n;
      const remote=next.description || '';
      if(force || n.text===n.googleBase || n.text===remote)return {...n,text:remote,googleBase:remote};
      if(remote!==n.googleBase)conflicts.push('Detalhes');
      return n;
    });
    result.googleCalendarConflicts = conflicts;
    return result;
  }
  function reconcile(current, events, {baseline=current,calendarId,colors={},columnId,uid,ignored=[],now=new Date(),days=366}) {
    const byEvent = new Map(events.filter(e=>e.id).map(e=>[e.id,e]));
    const before = new Map(baseline.map(c=>[c.id,c]));
    const linked = new Set();let updated=0,created=0,conflicts=0;
    const cards = current.map(card=>{
      if (!card.googleCalendarEventId || (card.googleCalendarId && card.googleCalendarId !== calendarId)) return card;
      linked.add(card.googleCalendarEventId);
      const event=byEvent.get(card.googleCalendarEventId);if(!event)return card;
      // A local deletion/recreation while fetching must not turn a new local record into a baseline.
      const base=before.get(card.id);if(!base || base.googleCalendarEventId!==card.googleCalendarEventId)return card;
      const next=mergeSource(card,source(event,colors,card.googleCalendarSource),base);
      next.googleCalendarId=calendarId;
      if(fingerprint(next)===fingerprint(card))return card;
      next.lastUpdated=now.toISOString();updated++;if(next.googleCalendarConflicts?.length)conflicts++;
      return next;
    });
    const today=boundary({dateTime:now.toISOString()}).date;
    const horizon=boundary({dateTime:new Date(now.getTime()+importDays(days)*86400000).toISOString()}).date;
    const baseLinks=new Set(baseline.filter(c=>!c.googleCalendarId||c.googleCalendarId===calendarId).map(c=>c.googleCalendarEventId));
    let order=current.reduce((m,c)=>Math.max(m,c.order||0),0);
    const dismissed=new Set(ignored);
    for(const event of byEvent.values()){
      // Do not recreate a card deleted locally during this fetch.
      if(linked.has(event.id)||baseLinks.has(event.id)||event.status==='cancelled'||event.status==='unavailable')continue;
      if(dismissed.has(JSON.stringify([calendarId,event.id])))continue;
      const next=source(event,colors);if(!columnId||!next.deadlineDate||next.deadlineDate<today||next.deadlineDate>horizon)continue;
      cards.push(editableDetails({id:uid(),name:next.name,columnId,googleCalendarEventId:event.id,googleCalendarId:calendarId,
        googleCalendarSource:next,googleCalendarStatus:next.status,googleCalendarColor:next.color,googleCalendarConflicts:[],
        deadlineDate:next.deadlineDate,deadlineTime:next.deadlineTime,address:next.location,link:event.htmlLink || '',category:'Importado',rating:4,
        appointmentEndDate:next.endDate,appointmentEndTime:next.endTime,
        notes:[],value:0,activity:'Interna',duration:'Horas',createdAt:now.toISOString(),lastUpdated:now.toISOString(),order:++order}));created++;
    }
    return {cards,updated,created,conflicts};
  }
  class Reader {
    constructor(){this.cursor='';this.day='';this.scope='';this.busy=false;}
    async read(api,calendarId,now=new Date(),linked=[],days=366){
      if(this.busy)return null;
      this.busy=true;
      try {
        const day=boundary({dateTime:now.toISOString()}).date;
        const scope=JSON.stringify([calendarId,importDays(days)]);
        const endDay=boundary({dateTime:new Date(now.getTime()+(importDays(days)+1)*86400000).toISOString()}).date;
        let cursor=this.day===day && (!this.scope || this.scope===scope)?this.cursor:'';
        for(let attempt=0;attempt<2;attempt++){
          const items=[];let pageToken;let nextCursor='';const pages=new Set();
          try {
            do {
              const response=await api.list({calendarId,singleEvents:true,showDeleted:true,maxResults:250,fields,
                ...(cursor?{syncToken:cursor}:{timeMin:day+'T00:00:00-03:00',timeMax:endDay+'T00:00:00-03:00'}),
                ...(pageToken?{pageToken}:{})});
              if(!response.result || (response.result.items!==undefined && !Array.isArray(response.result.items)))throw Error('Resposta inválida do Google');
              items.push(...(response.result?.items||[]));pageToken=response.result?.nextPageToken;
              if(pageToken && pages.has(pageToken))throw Error('Paginação repetida do Google');
              if(pageToken)pages.add(pageToken);
              nextCursor=response.result?.nextSyncToken||'';
            }while(pageToken);
            if(!cursor && api.get){
              const seen=new Set(items.map(e=>e.id));
              const missing=[...new Set(linked.filter(c=>c.googleCalendarEventId&&(!c.googleCalendarId||c.googleCalendarId===calendarId)&&!seen.has(c.googleCalendarEventId)).map(c=>c.googleCalendarEventId))];
              // A known event may have moved outside the initial date window. Never infer deletion from absence.
              for(let i=0;i<missing.length;i+=3)items.push(...await Promise.all(missing.slice(i,i+3).map(async eventId=>{
                try{return (await api.get({calendarId,eventId})).result;}
                catch(error){if([404,410].includes(error.status||error.result?.error?.code))return{id:eventId,status:'unavailable'};throw error;}
              })));
            }
            return {items,cursor:nextCursor,day,scope,full:!cursor};
          } catch(error){if(attempt===0 && (error.status===410 || error.result?.error?.code===410)){cursor='';continue;}throw error;}
        }
      }finally{this.busy=false;}
    }
    accept(batch){this.cursor=batch.cursor;this.day=batch.day;this.scope=batch.scope || '';}
  }
  root.KanbanCalendar={boundary,source,mergeSource,reconcile,editableDetails,resolveDetails,importDays,readError,Reader};
  if(typeof module!=='undefined')module.exports=root.KanbanCalendar;
})(typeof window==='undefined'?globalThis:window);
