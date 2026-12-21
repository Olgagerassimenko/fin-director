/* Общая часть сайта: меню, статус источников, отрисовка таблиц отчётов. */
window.FZA = window.FZA || {};

FZA.PAGES = [
  {href:'index.html',  name:'Главная'},
  {href:'prodazhi.html', name:'Продажи'},
  {href:'dds.html',     name:'ДДС'},
  {href:'dz-kz.html',   name:'ДЗ и КЗ'},
  {href:'opiu.html',    name:'ОПиУ'},
  {href:'nastroika.html', name:'Как подключить данные'}
];

/* Источники: сюда сборщик пишет дату последней выгрузки. null — ещё не подключён. */
FZA.SOURCES = [
  {key:'iiko', name:'айко Астана', what:'продажи, чеки, списания, себестоимость', updated:null},
  {key:'1c',   name:'1С по Астане', what:'банк, касса, реализации, поступления', updated:null},
  {key:'oerp', name:'O·ERP', what:'документы и проводки астанинского юрлица', updated:null}
];

FZA.num = function(v){
  if(v===null||v===undefined||v==='') return null;
  var n = Math.round(Number(v));
  if(!isFinite(n)) return null;
  return (n<0?'\u2212':'') + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g,' ');
};
FZA.cell = function(v){
  var s = FZA.num(v);
  return s===null ? '<td class="empty">\u2014</td>' : '<td>'+s+'</td>';
};

FZA.nav = function(current){
  var el = document.getElementById('nav');
  if(!el) return;
  el.innerHTML = FZA.PAGES.map(function(p){
    return '<a href="'+p.href+'"'+(p.href===current?' class="on" aria-current="page"':'')+'>'+p.name+'</a>';
  }).join('');
};

FZA.stamp = function(data){
  var el = document.getElementById('stamp');
  if(!el) return;
  el.textContent = data && data.updated ? ('данные на ' + data.updated) : 'данные не подключены';
};

/* Рисует таблицу отчёта. Нет данных — те же строки с прочерками, чтобы структура была видна заранее. */
FZA.table = function(cfg, data){
  var host = document.getElementById('report');
  if(!host) return;
  var rows = (data && data.rows && data.rows.length) ? data.rows : cfg.rows.map(function(r){
    return typeof r === 'string' ? {name:r, values:[]} : r;
  });
  var head = '<thead><tr>' + cfg.columns.map(function(c){return '<th>'+c+'</th>';}).join('') + '</tr></thead>';
  var body = rows.map(function(r){
    if(r.section) return '<tr class="sec"><td colspan="'+cfg.columns.length+'">'+r.section+'</td></tr>';
    var cells = '';
    for(var i=1;i<cfg.columns.length;i++) cells += FZA.cell(r.values ? r.values[i-1] : null);
    return '<tr'+(r.total?' class="tot"':'')+'><td>'+r.name+'</td>'+cells+'</tr>';
  }).join('');
  host.innerHTML = '<div class="tw"><table>'+head+'<tbody>'+body+'</tbody></table></div>';
};

/* Самопроверка: та же идея, что в Пульсе — страница сама говорит, сошлись ли цифры. */
FZA.check = function(data){
  var el = document.getElementById('check');
  if(!el) return;
  el.textContent = (data && data.updated)
    ? 'Проверка: источник ' + (data.source||'\u2014') + ', данные на ' + data.updated + '.'
    : 'Проверка не выполняется: источник ещё не подключён, цифры в таблице не рассчитаны.';
};

FZA.init = function(cfg, data){
  FZA.nav(cfg.href);
  FZA.stamp(data);
  FZA.table(cfg, data);
  FZA.check(data);
  var b = document.getElementById('banner');
  if(b && data && data.updated) b.style.display = 'none';
};
