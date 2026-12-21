(() => {
  "use strict";
  const CACHE_KEY = "tt_emote_engine_cache_v1";
  const CACHE_TTL = 6 * 60 * 60 * 1000;
  const PARTIAL_CACHE_RETRY_MS = 5 * 60 * 1000;
  const MAX_GLOBAL = 3500;
  const MAX_CHANNEL = 420;
  const MAX_CHANNEL_CACHES = 6;
  const CLIENT_ID = "kimne78kx3ncx6brgo4mv6w6ki5h1ko";
  const RESERVED = new Set(["directory","downloads","settings","subscriptions","inventory","wallet","drops","turbo","videos","clips","search","jobs","p","popout","moderator","moderation","creator-dashboard","collections","friends","browse","clip","login","signup","about","following"]);
  const state = {
    enabled: true, initialized: false, channel: "", global: [], channelEmotes: [],
    index: new Map(), cache: { global: null, channels: {}, twitchIds: {} },
    globalRequest: null, channelRequests: new Map(), retryTimer: 0
  };

  function channelName(value) {
    const name = String(value || "").trim().replace(/^@/, "").toLowerCase();
    return /^[a-z0-9_]{2,25}$/.test(name) && !RESERVED.has(name) ? name : "";
  }
  function currentChannel() { return channelName(location.pathname.split("/").filter(Boolean)[0] || ""); }

  function cacheIsFresh(entry) {
    const fetchedAt = Number(entry?.fetchedAt);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || fetchedAt > Date.now() + 60000) return false;
    const age = Math.max(0, Date.now() - fetchedAt);
    if (entry.complete === false) {
      const retryAt = Number(entry.retryAt);
      return Number.isFinite(retryAt) ? Date.now() < retryAt : age < PARTIAL_CACHE_RETRY_MS;
    }
    return age < CACHE_TTL;
  }

  function schedulePartialCacheRetry() {
    if (state.retryTimer) window.clearTimeout(state.retryTimer);
    state.retryTimer = 0;
    if (!state.enabled) return;

    const channel = currentChannel();
    const entries = [state.cache.global, channel ? state.cache.channels?.[channel] : null]
      .filter((entry) => entry?.complete === false);
    if (!entries.length) return;

    const retryTimes = entries.map((entry) => {
      const retryAt = Number(entry.retryAt);
      return Number.isFinite(retryAt) ? retryAt : Number(entry.fetchedAt) + PARTIAL_CACHE_RETRY_MS;
    }).filter(Number.isFinite);
    if (!retryTimes.length) return;

    const nextRetryAt = Math.min(...retryTimes);
    state.retryTimer = window.setTimeout(async () => {
      state.retryTimer = 0;
      if (!state.enabled) return;

      const retryChannel = currentChannel();
      const jobs = [];
      if (state.cache.global?.complete === false && !cacheIsFresh(state.cache.global)) {
        jobs.push(loadGlobal());
      }
      const channelCache = retryChannel ? state.cache.channels?.[retryChannel] : null;
      if (channelCache?.complete === false && !cacheIsFresh(channelCache)) {
        jobs.push(loadChannel(retryChannel));
      }
      await Promise.allSettled(jobs);
      schedulePartialCacheRetry();
    }, Math.max(250, nextRetryAt - Date.now() + 100));
  }

  function api(url, method = "GET", body = "") {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "TT_FETCH_EMOTE_JSON", url, method, body }, (response) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!response?.ok) return reject(new Error(response?.message || "API request failed"));
        resolve(response.data);
      });
    });
  }

  function validName(value) {
    const name = String(value || "").trim();
    return /^[A-Za-z0-9_:!?-]{1,40}$/.test(name) && /[A-Za-z0-9]/.test(name) ? name : "";
  }
  function sevenUrl(item, id) {
    const files = Array.isArray(item?.host?.files) ? item.host.files : [];
    const file = files.find((f) => /3x/i.test(String(f.name || "")) && /webp/i.test(String(f.format || f.name || ""))) ||
      files.find((f) => /2x/i.test(String(f.name || "")) && /webp/i.test(String(f.format || f.name || ""))) ||
      files.find((f) => /2x/i.test(String(f.name || ""))) || files[0];
    if (item?.host?.url && file?.name) {
      const host = String(item.host.url).startsWith("//") ? "https:" + item.host.url : String(item.host.url);
      return host.replace(/\/$/, "") + "/" + String(file.name).replace(/^\//, "");
    }
    return "https://cdn.7tv.app/emote/" + encodeURIComponent(id) + "/2x.webp";
  }
  function fromSeven(raw, scope) {
    const item = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    const id = String(item?.id || "");
    const name = validName(item?.name || raw?.name);
    if (!id || !name) return null;
    return { key:"7tv:"+id, id, name, provider:"7tv", url:sevenUrl(item,id), animated:Boolean(item?.animated || (Number(item?.flags)&1)), scope };
  }
  function fromBttv(raw, scope) {
    if (raw?.modifier) return null;
    const id = String(raw?.id || ""), name = validName(raw?.code || raw?.name);
    if (!id || !name) return null;
    return { key:"bttv:"+id, id, name, provider:"bttv", url:"https://cdn.betterttv.net/emote/"+encodeURIComponent(id)+"/2x.webp", animated:Boolean(raw?.animated), scope };
  }
  function fromFfz(raw, scope) {
    const id = String(raw?.id || ""), name = validName(raw?.name);
    if (!id || !name || raw?.hidden) return null;
    const animated = raw?.animated && typeof raw.animated === "object" ? raw.animated : null;
    let url = animated?.["2"] || animated?.["1"] || raw?.urls?.["2"] || raw?.urls?.["1"];
    if (!url) return null;
    url = String(url);
    if (url.startsWith("//")) url = "https:" + url;
    else if (url.startsWith("/")) url = "https://cdn.frankerfacez.com" + url;
    if (!url.startsWith("https://")) return null;
    return { key:"ffz:"+id, id, name, provider:"ffz", url, animated:Boolean(animated), scope };
  }
  function unique(items, limit) {
    const result = new Map();
    for (const item of items) {
      if (!item?.key || !item.name || !item.url || result.has(item.key)) continue;
      result.set(item.key,item);
      if (result.size >= limit) break;
    }
    return [...result.values()];
  }
  function ffzEmotes(payload, global) {
    const sets = payload?.sets && typeof payload.sets === "object" ? payload.sets : {};
    let ids = global && Array.isArray(payload?.default_sets) ? payload.default_sets.map(String) : [];
    if (!ids.length && Number.isFinite(Number(payload?.room?.set))) ids = [String(payload.room.set)];
    if (!ids.length && Number.isFinite(Number(payload?.room?.set_id))) ids = [String(payload.room.set_id)];
    if (!ids.length) ids = Object.keys(sets);
    return ids.flatMap((id) => {
      const set = sets[id];
      return !set ? [] : Array.isArray(set.emoticons) ? set.emoticons : Array.isArray(set.emotes) ? set.emotes : [];
    });
  }
  function readCache(list, scope) {
    if (!Array.isArray(list)) return [];
    return list.filter((item) => item && validName(item.name) && /^https:\/\//i.test(String(item.url || "")) && ["7tv","bttv","ffz"].includes(item.provider))
      .map((item) => ({ key:String(item.key), id:String(item.id), name:validName(item.name), provider:item.provider, url:String(item.url), animated:Boolean(item.animated), scope }));
  }
  function notifyChanged() { document.dispatchEvent(new Event("tt-emotes-updated")); }

  function rebuildIndex() {
    const next = new Map();
    if (state.enabled) {
      const rank = { "7tv":0, bttv:1, ffz:2 };
      const list = [...state.channelEmotes, ...state.global].sort((a,b) => a.scope !== b.scope
        ? (a.scope === "channel" ? -1 : 1) : rank[a.provider] - rank[b.provider]);
      for (const item of list) if (!next.has(item.name)) next.set(item.name,item);
    }
    state.index = next;
    notifyChanged();
  }
  async function saveCache() {
    try {
      const keys = Object.keys(state.cache.channels || {}).sort((a,b) => (state.cache.channels[b]?.fetchedAt || 0)-(state.cache.channels[a]?.fetchedAt || 0));
      state.cache.channels = Object.fromEntries(keys.slice(0,MAX_CHANNEL_CACHES).map((key)=>[key,state.cache.channels[key]]));
      const ids = Object.keys(state.cache.twitchIds || {}).sort((a,b)=>(state.cache.twitchIds[b]?.fetchedAt || 0)-(state.cache.twitchIds[a]?.fetchedAt || 0));
      state.cache.twitchIds = Object.fromEntries(ids.slice(0,100).map((key)=>[key,state.cache.twitchIds[key]]));
      const snapshot = JSON.parse(JSON.stringify(state.cache));
      await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: "TT_SAVE_EMOTE_CACHE", cache: snapshot }, (response) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!response?.ok) return reject(new Error(response?.message || "Background не сохранил кеш."));
          resolve();
        });
      });
    } catch (error) { console.warn("Twitch Tuner: не удалось сохранить кеш эмотов.",error); }
  }

  function sameCacheRecord(left, right) {
    if (left === right) return true;
    if (!left || !right || Number(left.fetchedAt) !== Number(right.fetchedAt) ||
        left.complete !== right.complete || Number(left.retryAt) !== Number(right.retryAt)) return false;
    const a = Array.isArray(left.emotes) ? left.emotes : [];
    const b = Array.isArray(right.emotes) ? right.emotes : [];
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      const first = a[index], second = b[index];
      if (first?.key !== second?.key || first?.id !== second?.id ||
          first?.name !== second?.name || first?.provider !== second?.provider ||
          first?.url !== second?.url || Boolean(first?.animated) !== Boolean(second?.animated)) return false;
    }
    return true;
  }

  function shouldAdoptCacheRecord(incoming, current) {
    if (!incoming || typeof incoming !== "object") return false;
    if (!current || typeof current !== "object") return true;
    const incomingAt = Number(incoming.fetchedAt) || 0;
    const currentAt = Number(current.fetchedAt) || 0;
    return incomingAt > currentAt || (incomingAt === currentAt && !sameCacheRecord(incoming, current));
  }

  function mergeSharedCache(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    let changed = false;
    let rebuild = false;

    if (shouldAdoptCacheRecord(raw.global, state.cache.global)) {
      state.cache.global = raw.global;
      changed = true;
      if (cacheIsFresh(raw.global)) {
        state.global = readCache(raw.global.emotes, "global");
        rebuild = true;
      }
    }

    const incomingChannels = raw.channels && typeof raw.channels === "object" && !Array.isArray(raw.channels)
      ? raw.channels : {};
    for (const [rawName, record] of Object.entries(incomingChannels).slice(0, 100)) {
      const name = channelName(rawName);
      if (!name || !record || typeof record !== "object") continue;
      if (!shouldAdoptCacheRecord(record, state.cache.channels?.[name])) continue;
      state.cache.channels[name] = record;
      changed = true;
      if (name === state.channel && cacheIsFresh(record)) {
        state.channelEmotes = readCache(record.emotes, "channel");
        rebuild = true;
      }
    }

    const incomingIds = raw.twitchIds && typeof raw.twitchIds === "object" && !Array.isArray(raw.twitchIds)
      ? raw.twitchIds : {};
    for (const [rawName, record] of Object.entries(incomingIds).slice(0, 200)) {
      const name = channelName(rawName);
      const id = String(record?.id || "");
      const fetchedAt = Number(record?.fetchedAt);
      if (!name || !/^\\d{3,20}$/.test(id) || !Number.isFinite(fetchedAt)) continue;
      const current = state.cache.twitchIds?.[name];
      if (!current || fetchedAt > Number(current.fetchedAt)) {
        state.cache.twitchIds[name] = { id, fetchedAt };
        changed = true;
      }
    }

    if (!changed) return;
    const channelKeys = Object.keys(state.cache.channels || {})
      .sort((a, b) => Number(state.cache.channels[b]?.fetchedAt || 0) - Number(state.cache.channels[a]?.fetchedAt || 0))
      .slice(0, MAX_CHANNEL_CACHES);
    state.cache.channels = Object.fromEntries(channelKeys.map((key) => [key, state.cache.channels[key]]));
    const idKeys = Object.keys(state.cache.twitchIds || {})
      .sort((a, b) => Number(state.cache.twitchIds[b]?.fetchedAt || 0) - Number(state.cache.twitchIds[a]?.fetchedAt || 0))
      .slice(0, 100);
    state.cache.twitchIds = Object.fromEntries(idKeys.map((key) => [key, state.cache.twitchIds[key]]));

    if (rebuild && state.enabled && state.initialized) rebuildIndex();
    if (state.enabled) schedulePartialCacheRetry();
  }

  let cacheStorageListenerAttached = false;
  function attachCacheStorageListener() {
    if (cacheStorageListenerAttached || !chrome.storage?.onChanged?.addListener) return;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      const incoming = changes?.[CACHE_KEY]?.newValue;
      if (incoming) mergeSharedCache(incoming);
    });
    cacheStorageListenerAttached = true;
  }

  async function loadGlobal() {
    if (state.globalRequest) return state.globalRequest;
    const cached = state.cache.global;
    if (cacheIsFresh(cached)) {
      state.global = readCache(cached.emotes,"global"); rebuildIndex(); return state.global;
    }
    state.globalRequest = (async () => {
      const endpoints = [
        ["7tv","https://api.7tv.app/v3/emote-sets/global"],
        ["bttv","https://api.betterttv.net/3/cached/emotes/global"],
        ["ffz","https://api.frankerfacez.com/v1/set/global"]
      ];
      const responses = await Promise.allSettled(endpoints.map(([,url])=>api(url)));
      const successfulProviders = responses.filter((result) => result.status === "fulfilled").length;
      const all = [];
      responses.forEach((result,index)=>{
        if (result.status!=="fulfilled") return;
        const provider=endpoints[index][0], payload=result.value;
        let items=[];
        if (provider==="7tv") {
          const values=Array.isArray(payload)?payload:Array.isArray(payload?.emotes)?payload.emotes:Array.isArray(payload?.data?.emotes)?payload.data.emotes:[];
          items=values.map((item)=>fromSeven(item,"global"));
        } else if (provider==="bttv") items=(Array.isArray(payload)?payload:[]).map((item)=>fromBttv(item,"global"));
        else items=ffzEmotes(payload,true).map((item)=>fromFfz(item,"global"));
        all.push(...unique(items.filter(Boolean),MAX_GLOBAL));
      });
      const cleaned=unique(all,MAX_GLOBAL*3);
      if (successfulProviders > 0) {
        const fetchedAt = Date.now();
        const complete = successfulProviders === endpoints.length;
        state.global = cleaned;
        state.cache.global = {
          fetchedAt,
          complete,
          retryAt: fetchedAt + (complete ? CACHE_TTL : PARTIAL_CACHE_RETRY_MS),
          emotes: cleaned
        };
        await saveCache();
        rebuildIndex();
      } else {
        const failedAt = Date.now();
        state.cache.global = {
          fetchedAt: failedAt,
          complete: false,
          retryAt: failedAt + PARTIAL_CACHE_RETRY_MS,
          emotes: state.global
        };
        await saveCache();
        schedulePartialCacheRetry();
        console.info("Twitch Tuner: глобальные каталоги эмотов временно недоступны.");
      }
      if (successfulProviders > 0) schedulePartialCacheRetry();
      return state.global;
    })().catch((error)=>{console.warn("Twitch Tuner: каталоги эмотов временно недоступны.",error);return state.global;})
      .finally(()=>{state.globalRequest=null;});
    return state.globalRequest;
  }

  async function twitchId(channel) {
    const cached=state.cache.twitchIds?.[channel];
    if (cached?.id && Date.now()-cached.fetchedAt<30*24*60*60*1000) return cached.id;
    const query="query { user(login: "+JSON.stringify(channel)+") { id } }";
    const payload=await api("https://gql.twitch.tv/gql","POST",JSON.stringify({query}));
    const data=Array.isArray(payload)?payload[0]:payload;
    const id=String(data?.data?.user?.id || "");
    if (!/^\d{3,20}$/.test(id)) throw new Error("Twitch не вернул ID канала.");
    state.cache.twitchIds[channel]={id,fetchedAt:Date.now()};
    return id;
  }
  async function sevenChannel(id) {
    const payload = await api("https://api.7tv.app/v3/users/twitch/" + encodeURIComponent(id));
    const root = Array.isArray(payload) ? payload[0] : payload;
    const user = root?.user && typeof root.user === "object" ? root.user : null;
    const connections = [
      ...(Array.isArray(root?.connections) ? root.connections : []),
      ...(Array.isArray(user?.connections) ? user.connections : [])
    ];
    const twitchConnection = connections.find((item) =>
      String(item?.platform || "").toLowerCase() === "twitch"
    );
    const candidates = [
      root?.emote_set,
      user?.emote_set,
      twitchConnection?.emote_set
    ];
    let set = candidates.find((item) => item && typeof item === "object") || null;
    const setId = String(
      set?.id ||
      (typeof root?.emote_set === "string" ? root.emote_set : "") ||
      root?.emote_set_id ||
      user?.emote_set_id ||
      user?.style?.active_emote_set_id ||
      twitchConnection?.emote_set_id ||
      ""
    );
    if (!Array.isArray(set?.emotes) && setId) {
      set = await api("https://api.7tv.app/v3/emote-sets/" + encodeURIComponent(setId));
    }
    return (Array.isArray(set?.emotes) ? set.emotes : [])
      .map((item) => fromSeven(item, "channel")).filter(Boolean);
  }
  async function bttvChannel(id) {
    const payload=await api("https://api.betterttv.net/3/cached/users/twitch/"+encodeURIComponent(id));
    return [
      ...(Array.isArray(payload?.channelEmotes)?payload.channelEmotes:[]),
      ...(Array.isArray(payload?.sharedEmotes)?payload.sharedEmotes:[])
    ].map((item)=>fromBttv(item,"channel")).filter(Boolean);
  }
  async function ffzChannel(channel) {
    const payload=await api("https://api.frankerfacez.com/v1/room/"+encodeURIComponent(channel));
    return ffzEmotes(payload,false).map((item)=>fromFfz(item,"channel")).filter(Boolean);
  }
  async function loadChannel(channel) {
    const cached=state.cache.channels?.[channel];
    if (cacheIsFresh(cached)) {
      if (state.channel===channel) {state.channelEmotes=readCache(cached.emotes,"channel");rebuildIndex();}
      return;
    }
    if (state.channelRequests.has(channel)) return state.channelRequests.get(channel);
    const request=(async()=>{
      const [ffz,twitch]=await Promise.allSettled([
        ffzChannel(channel),
        twitchId(channel).then(async(id)=>{
          const [seven,bttv]=await Promise.allSettled([sevenChannel(id),bttvChannel(id)]);
          return {
            seven:seven.status==="fulfilled"?seven.value:[],
            bttv:bttv.status==="fulfilled"?bttv.value:[],
            sevenAvailable:seven.status==="fulfilled",
            bttvAvailable:bttv.status==="fulfilled"
          };
        })
      ]);
      const twitchResult = twitch.status === "fulfilled" ? twitch.value : null;
      const successfulProviders = [
        ffz.status === "fulfilled",
        Boolean(twitchResult?.sevenAvailable),
        Boolean(twitchResult?.bttvAvailable)
      ];
      if (!successfulProviders.some(Boolean)) {
        const failedAt = Date.now();
        state.cache.channels[channel] = {
          fetchedAt: failedAt,
          complete: false,
          retryAt: failedAt + PARTIAL_CACHE_RETRY_MS,
          emotes: Array.isArray(cached?.emotes) ? cached.emotes : []
        };
        await saveCache();
        schedulePartialCacheRetry();
        return;
      }
      const list=[];
      if(ffz.status==="fulfilled") list.push(...ffz.value);
      if(twitchResult) list.push(...twitchResult.seven,...twitchResult.bttv);
      const cleaned=unique(list,MAX_CHANNEL*3);
      const fetchedAt = Date.now();
      const complete = successfulProviders.every(Boolean);
      state.cache.channels[channel]={
        fetchedAt,
        complete,
        retryAt: fetchedAt + (complete ? CACHE_TTL : PARTIAL_CACHE_RETRY_MS),
        emotes:cleaned
      };
      await saveCache();
      if(state.channel===channel){state.channelEmotes=cleaned;rebuildIndex();}
      schedulePartialCacheRetry();
    })().catch((error)=>console.warn("Twitch Tuner: набор эмотов канала временно недоступен.",error))
      .finally(()=>state.channelRequests.delete(channel));
    state.channelRequests.set(channel,request);
    return request;
  }
  async function syncChannel() {
    if(!state.enabled)return;
    const channel=currentChannel();
    if(channel===state.channel)return;
    state.channel=channel;state.channelEmotes=[];rebuildIndex();
    if(!channel)return;
    const cached=state.cache.channels?.[channel];
    if(cacheIsFresh(cached)){
      state.channelEmotes=readCache(cached.emotes,"channel");rebuildIndex();
    }
    await loadChannel(channel);
    schedulePartialCacheRetry();
  }

  function restoreRenderedEmotes() {
    const wrappers = document.querySelectorAll(".tt-custom-emote");
    for (const wrapper of wrappers) {
      const name = String(
        wrapper.dataset?.ttEmoteName ||
        wrapper.querySelector(".tt-emote-accessible")?.textContent ||
        wrapper.getAttribute("aria-label") ||
        ""
      );
      if (name) wrapper.replaceWith(document.createTextNode(name));
    }
  }

  function emoteNode(item) {
    const wrapper=document.createElement("span");
    wrapper.className="tt-custom-emote";wrapper.title=item.name+" · "+item.provider.toUpperCase();
    wrapper.dataset.ttEmoteName = item.name;
    wrapper.setAttribute("role","img");wrapper.setAttribute("aria-label",item.name);
    const image=document.createElement("img");
    image.src=item.url;image.alt=item.name;image.loading="lazy";image.decoding="async";
    image.draggable=false;image.referrerPolicy="no-referrer";wrapper.append(image);
    const label=document.createElement("span");
    label.className="tt-emote-accessible";label.textContent=item.name;label.setAttribute("aria-hidden","true");wrapper.append(label);
    image.addEventListener("error",()=>{if(wrapper.isConnected)wrapper.replaceWith(document.createTextNode(item.name));},{once:true});
    return wrapper;
  }
  function replaceText(node) {
    const value=node.nodeValue||"";
    if(!value||value.length>1500||/(?:https?:\/\/|www\.)/i.test(value))return false;
    const regex=/\S+/g,matches=[];
    let match;
    while((match=regex.exec(value))){
      const token=match[0],base=match.index;
      let item=state.index.get(token),start=0,end=token.length;
      // Preserve exact punctuation-based emote names first (:tf:, D:, c!).
      // Only trim sentence punctuation when the full token is not an emote.
      if(!item){
        while(start<end&&/[.,!?;()[\]{}"'“”<>…]/.test(token[start]))start++;
        while(end>start&&/[.,!?;()[\]{}"'“”<>…]/.test(token[end-1]))end--;
        if(start<end)item=state.index.get(token.slice(start,end));
      }
      if(item)matches.push({start:base+start,end:base+end,item});
    }
    if(!matches.length)return false;
    const fragment=document.createDocumentFragment();let cursor=0;
    for(const found of matches){fragment.append(document.createTextNode(value.slice(cursor,found.start)));fragment.append(emoteNode(found.item));cursor=found.end;}
    fragment.append(document.createTextNode(value.slice(cursor)));node.replaceWith(fragment);return true;
  }
  function renderMessage(message) {
    if(!state.enabled||!state.index.size||!(message instanceof HTMLElement))return false;
    const target=message.querySelector('[data-a-target="chat-message-text"], [data-test-selector="chat-message-text"]');
    if(!target)return false;
    const walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT,{
      acceptNode(node){
        if(!node.nodeValue||!node.nodeValue.trim())return NodeFilter.FILTER_REJECT;
        if(node.parentElement?.closest("a, .tt-custom-emote, [data-a-target='emote-container']"))return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes=[];let node;while((node=walker.nextNode()))nodes.push(node);
    let changed=false;for(const textNode of nodes)if(textNode.isConnected&&replaceText(textNode))changed=true;
    return changed;
  }
  async function initialize(enabled=true) {
    state.enabled=Boolean(enabled);if(!state.enabled)return;
    attachCacheStorageListener();
    if(state.initialized){
      try {
        const stored = await chrome.storage.local.get(CACHE_KEY);
        if (stored[CACHE_KEY]) mergeSharedCache(stored[CACHE_KEY]);
      } catch (_) {}
      if(!state.enabled)return;
      loadGlobal();syncChannel();schedulePartialCacheRetry();return;
    }
    state.initialized=true;
    try{
      const stored=await chrome.storage.local.get(CACHE_KEY),cache=stored[CACHE_KEY];
      if(cache&&typeof cache==="object")mergeSharedCache(cache);
    }catch(_){}
    if(!state.enabled)return;
    if(cacheIsFresh(state.cache.global))state.global=readCache(state.cache.global.emotes,"global");
    state.channel="";
    rebuildIndex();loadGlobal();syncChannel();schedulePartialCacheRetry();
  }
  function setEnabled(enabled){
    state.enabled=Boolean(enabled);
    if(!state.enabled){
      if(state.retryTimer)window.clearTimeout(state.retryTimer);
      state.retryTimer=0;
      restoreRenderedEmotes();
      rebuildIndex();
      return;
    }
    rebuildIndex();
    initialize(true);
  }
  window.TwitchTunerEmotes={initialize,setEnabled,syncChannel,hasEmotes:()=>Boolean(state.enabled&&state.index.size),renderMessage};
})();
