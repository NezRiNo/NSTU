const C='nstu-plus-v58';
self.addEventListener('install',function(e){
  e.waitUntil(caches.open(C).then(function(c){return c.addAll(['./','./index.html','./manifest.json','./icon-nstu.png','./lecture-ocr-worker.js'])}).then(function(){return self.skipWaiting()}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(k){return Promise.all(k.filter(function(x){return x!==C}).map(function(x){return caches.delete(x)}))}).then(function(){return self.clients.claim()}));
});
self.addEventListener('push',function(e){
  var data={};
  try{data=e.data?e.data.json():{}}catch(_){try{data={body:e.data?e.data.text():''}}catch(__){data={}}}
  var title=data.title||'НГТУ+';
  var options={body:data.body||'У вас новое уведомление.',icon:'./icon-nstu.png',badge:'./icon-nstu.png',tag:data.tag||'nstu-push',data:{url:data.data&&data.data.url?data.data.url:'./'},renotify:false};
  e.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener('notificationclick',function(e){
  e.notification.close();
  var target=e.notification.data&&e.notification.data.url?e.notification.data.url:'./';
  var url=new URL(target,self.registration.scope).href;
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(function(list){
    for(var i=0;i<list.length;i++){var client=list[i];if(new URL(client.url).origin===self.location.origin){client.navigate(url);return client.focus()}}
    return clients.openWindow(url);
  }));
});
self.addEventListener('fetch',function(e){
  var r=e.request;if(r.method!=='GET')return;
  var u=new URL(r.url);
  if(u.origin===self.location.origin){
    e.respondWith(fetch(r).then(function(res){
      if(res&&res.ok){var cp=res.clone();caches.open(C).then(function(c){c.put(r,cp)})}
      return res;
    }).catch(function(){
      return caches.match(r).then(function(cached){
        if(cached)return cached;
        if(r.mode==='navigate'||r.destination==='document')return caches.match('./index.html');
        return Response.error();
      });
    }));
  }else if(u.hostname==='cdn.jsdelivr.net'||u.hostname==='raw.githubusercontent.com'||u.hostname==='huggingface.co'){
    e.respondWith(caches.match(r).then(function(m){return m||fetch(r).then(function(res){if(res&&res.ok){var cp=res.clone();caches.open(C).then(function(c){c.put(r,cp)})}return res})}));
  }
});
