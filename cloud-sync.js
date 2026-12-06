/* Muguet Music: private Supabase account + cross-device library/audio sync. */
(() => {
  'use strict';
  const CFG = {
    url: 'https://owzhethlbzftluhoysis.supabase.co',
    key: 'sb_publishable_v4U9xcw8O6mcR2t4hRmhDw_Vj-kO_gv',
    table: 'music_tracks', bucket: 'muguet-audio', maxAudioBytes: 50 * 1024 * 1024
  };
  let client = null, currentUser = null, busy = false, suppressWatch = false, syncTimer = null;
  const $ = id => document.getElementById(id);
  const safeText = v => String(v == null ? '' : v);
  const when = v => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : 0; };
  const setStatus = (message, kind='info') => {
    const el = $('muguetCloudStatus'); if (!el) return;
    el.textContent = message; el.dataset.kind = kind;
  };
  const setProgress = (message, percent=null) => {
    const el = $('muguetCloudProgress'); if (!el) return;
    el.textContent = message;
    const bar = $('muguetCloudBar'); if (bar) { bar.style.width = percent == null ? '0%' : `${Math.max(0,Math.min(100,percent))}%`; bar.parentElement.hidden = percent == null; }
  };
  function ensureClient(){
    if (client) return client;
    if (!window.supabase || !window.supabase.createClient) throw new Error('Supabaseライブラリを読み込めません。通信環境を確認してください。');
    client = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession:true, autoRefreshToken:true, detectSessionInUrl:true } });
    return client;
  }
  function parseFavorites(){
    try {
      const raw = JSON.parse(localStorage.getItem('muguetFavorites') || '[]');
      if (Array.isArray(raw)) return new Set(raw.map(x => typeof x === 'string' ? x : (x && (x.trackId || x.id)) || '').filter(Boolean));
    } catch (_) {}
    return new Set();
  }
  function tracks(){
    try { if (typeof mm39EnsureIds === 'function') mm39EnsureIds(); } catch (_) {}
    return typeof library !== 'undefined' && Array.isArray(library) ? library : [];
  }
  function mapRemoteToLocal(row, existing){
    const t = existing || { trackId: row.client_id || `cloud_${row.id}`, audioKey:'', sourceType:'', title:'' };
    t.title = safeText(row.title);
    t.artist = safeText(row.artist);
    t.album = safeText(row.album);
    t.releaseId = row.release_id || t.releaseId || '';
    t.releaseTitle = row.release_title || t.releaseTitle || '';
    t.releaseType = row.release_type || t.releaseType || '';
    t.releaseDate = row.release_date || t.releaseDate || '';
    t.sourceType = row.source_type || (row.youtube_url ? 'youtube' : (row.audio_path ? 'local' : ''));
    t.youtubeUrl = row.youtube_url || '';
    const yt = safeText(row.youtube_url).match(/(?:v=|youtu\.be\/|embed\/)([\w-]{11})/);
    if (yt) t.youtubeId = yt[1];
    t.lyrics = row.lyrics || '';
    t.favorite = !!row.is_favorite;
    t.cloudAudioPath = row.audio_path || '';
    const remoteAudioTime = when(row.audio_updated_at);
    const localAudioTime = when(t.audioUpdatedAt);
    if (row.audio_path && remoteAudioTime > localAudioTime) t.cloudAudioPreferred = true;
    else if (localAudioTime >= remoteAudioTime) t.cloudAudioPreferred = false;
    t.audioUpdatedAt = row.audio_updated_at || t.audioUpdatedAt || '';
    t.cloudUpdatedAt = row.updated_at || '';
    if (row.duration_seconds != null) t.duration = Number(row.duration_seconds) || t.duration;
    return t;
  }
  function localRow(t, userId, favs){
    const id = safeText(t.trackId || t.id);
    const favorite = !!(t.favorite || t.isFavorite || t.is_favorite || favs.has(id));
    return {
      user_id: userId, client_id: id,
      title: safeText(t.title || '（タイトル未設定）'), artist: safeText(t.artist), album: safeText(t.album),
      release_id: safeText(t.releaseId) || null, release_title: safeText(t.releaseTitle) || null,
      release_type: safeText(t.releaseType) || null, release_date: t.releaseDate || null,
      source_type: t.sourceType || (t.youtubeId ? 'youtube' : (t.audioKey || t.audioUrl ? 'upload' : 'link')),
      youtube_url: t.youtubeUrl || (t.youtubeId ? `https://www.youtube.com/watch?v=${t.youtubeId}` : null),
      audio_path: t.cloudAudioPath || null, artwork_path: t.cloudArtworkPath || null,
      lyrics: t.lyrics || null, is_favorite: favorite,
      duration_seconds: Number(t.durationSeconds || t.duration || 0) || null,
      audio_updated_at: t.audioUpdatedAt || null,
      audio_size_bytes: Number(t.audioSizeBytes || 0) || null,
      audio_mime_type: t.audioMimeType || null,
      updated_at: t.updatedAt || new Date().toISOString()
    };
  }
  async function uploadTrackAudio(t, remote){
    if (!t.audioKey || typeof getAudioBlob !== 'function') return null;
    const blob = await getAudioBlob(t.audioKey);
    if (!blob) return null;
    if (blob.size > CFG.maxAudioBytes) throw new Error(`${t.title || '音源'} は50MBを超えるためクラウド保存できません（端末内には残ります）。`);
    const localTime = when(t.audioUpdatedAt || t.updatedAt) || Date.now();
    const remoteTime = when(remote && remote.audio_updated_at);
    if (remote && remote.audio_path && localTime <= remoteTime) { t.cloudAudioPath = remote.audio_path; t.cloudAudioPreferred = true; return remote.audio_path; }
    const name = safeText(t.audioName || 'audio.bin').replace(/[^\w.()\-ぁ-んァ-ヶ一-龠]/g, '_').slice(-90) || 'audio.bin';
    const path = `${currentUser.id}/${encodeURIComponent(safeText(t.trackId))}/${name}`;
    const { error } = await client.storage.from(CFG.bucket).upload(path, blob, { upsert:true, contentType:blob.type || 'application/octet-stream', cacheControl:'3600' });
    if (error) throw error;
    t.cloudAudioPath = path;
    t.cloudAudioPreferred = false;
    t.audioUpdatedAt = new Date(localTime).toISOString();
    t.audioSizeBytes = blob.size;
    t.audioMimeType = blob.type || 'application/octet-stream';
    return path;
  }
  function localReleases(){
    try { const value=JSON.parse(localStorage.getItem('muguetReleases') || '[]'); return Array.isArray(value) ? value : []; }
    catch (_) { return []; }
  }
  async function syncReleases(c){
    const local=localReleases();
    const { data, error }=await c.from('music_releases').select('*').eq('user_id',currentUser.id);
    if(error) throw error;
    let changed=false;
    const remote=data || [];
    for(const row of remote){
      if(!row.client_id) continue;
      let item=local.find(x=>safeText(x.id)===safeText(row.client_id));
      if(!item){
        item={id:row.client_id,type:row.type||'album',title:row.title||'',artist:row.artist||'',date:row.release_date||'',artworkKey:null,updatedAt:row.updated_at||''};
        local.push(item); changed=true; continue;
      }
      if(when(row.updated_at)>when(item.updatedAt)){
        item.type=row.type||item.type; item.title=row.title||item.title; item.artist=row.artist||item.artist;
        item.date=row.release_date||item.date; item.cloudArtworkPath=row.artwork_path||item.cloudArtworkPath||'';
        item.updatedAt=row.updated_at; changed=true;
      }
    }
    const now=new Date().toISOString();
    const payload=local.filter(x=>x && x.id).map(x=>{
      if(!x.updatedAt) x.updatedAt=now;
      return {user_id:currentUser.id,client_id:safeText(x.id),type:safeText(x.type||'album'),
        title:safeText(x.title),artist:safeText(x.artist),release_date:x.date||null,
        artwork_path:x.cloudArtworkPath||null,updated_at:x.updatedAt};
    });
    if(payload.length){
      const {error:upsertError}=await c.from('music_releases').upsert(payload,{onConflict:'user_id,client_id'});
      if(upsertError) throw upsertError;
    }
    if(changed || local.length) {
      const previousSuppress=suppressWatch; suppressWatch=true;
      try { localStorage.setItem('muguetReleases',JSON.stringify(local)); }
      finally { suppressWatch=previousSuppress; }
    }
    return changed;
  }
  async function syncAll(){
    if (busy) return;
    const c = ensureClient();
    const { data: sessionData, error: sessionError } = await c.auth.getSession();
    if (sessionError) throw sessionError;
    currentUser = sessionData.session && sessionData.session.user;
    if (!currentUser) { setStatus('ログインすると、スマホとPCのライブラリを同期できます。'); return; }
    busy = true;
    const list = tracks();
    try {
      setStatus('クラウドのアルバム・シングル情報を確認しています…');
      const releasesChanged=await syncReleases(c);
      const { data: rows, error } = await c.from(CFG.table).select('*').eq('user_id', currentUser.id);
      if (error) throw error;
      const remote = rows || [], remoteById = new Map(remote.map(r => [r.client_id, r]));
      let added = 0, merged = 0;
      for (const row of remote) {
        if (!row.client_id) continue;
        let local = list.find(t => safeText(t.trackId) === row.client_id);
        if (!local) { list.push(mapRemoteToLocal(row)); added++; continue; }
        const localTime = when(local.updatedAt || local.cloudUpdatedAt);
        const remoteTime = when(row.updated_at);
        if (remoteTime > localTime) { mapRemoteToLocal(row, local); local.updatedAt = row.updated_at; merged++; }
        else { local.cloudAudioPath = row.audio_path || local.cloudAudioPath || ''; local.cloudUpdatedAt = row.updated_at || local.cloudUpdatedAt || ''; }
      }
      suppressWatch = true;
      try { if (typeof save === 'function') save(); else localStorage.setItem('muguetLibrary', JSON.stringify(list)); }
      finally { suppressWatch = false; }
      const favs = parseFavorites();
      let uploaded = 0, skipped = 0;
      for (let i=0; i<list.length; i++) {
        const t = list[i];
        const remoteRow = remoteById.get(safeText(t.trackId));
        if (t.audioKey) {
          try { const p = await uploadTrackAudio(t, remoteRow); if (p) uploaded++; }
          catch (e) { skipped++; console.warn('[Muguet cloud] audio upload', t.title, e); }
        }
        setProgress(`曲情報を同期中 ${i+1}/${list.length}`, list.length ? ((i+1)/list.length)*75 : 75);
      }
      const payload = list.filter(t => t.trackId).map(t => localRow(t, currentUser.id, favs));
      if (payload.length) {
        const { error: upsertError } = await c.from(CFG.table).upsert(payload, { onConflict:'user_id,client_id' });
        if (upsertError) throw upsertError;
      }
      suppressWatch = true;
      try { localStorage.setItem('muguetLibrary', JSON.stringify(list)); localStorage.setItem('muguetLastCloudSync', new Date().toISOString()); }
      finally { suppressWatch = false; }
      const name = currentUser.user_metadata && currentUser.user_metadata.display_name;
      setStatus(`${name || 'ログイン中'}：同期完了（曲 ${list.length} 件、新規取得 ${added} 件、音源アップロード ${uploaded} 件${skipped ? `、未完了 ${skipped} 件` : ''}）`, skipped ? 'warn' : 'ok');
      setProgress('同期が完了しました。', 100);
      setTimeout(() => setProgress('', null), 4500);
      if (typeof renderAll === 'function' && (added || merged || releasesChanged)) renderAll();
    } finally { busy = false; }
  }
  async function downloadTrackAudio(track){
    if (!currentUser) {
      const { data } = await ensureClient().auth.getSession(); currentUser = data.session && data.session.user;
    }
    if (!currentUser || !track.cloudAudioPath) return null;
    const { data, error } = await ensureClient().storage.from(CFG.bucket).download(track.cloudAudioPath);
    if (error) throw error;
    return data;
  }
  window.MuguetCloud = { syncNow: syncAll, downloadTrackAudio, getUser:() => currentUser };

  function installUI(){
    const panel = document.querySelector('#settingsModal .settings-panel');
    if (!panel || $('muguetCloudPanel')) return;
    const section = document.createElement('div'); section.className = 'settings-section'; section.id = 'muguetCloudPanel';
    section.innerHTML = `
      <h3>クラウド同期・アカウント</h3>
      <p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">同じメールアドレスとパスワードでログインすると、曲情報・お気に入り・歌詞・対応する音源をスマホとPCで共有します。音源は非公開で保存されます。</p>
      <div id="muguetCloudStatus" role="status" aria-live="polite" style="font-size:12px;padding:10px 12px;border-radius:12px;background:#f1f7f3;color:#52665b;margin-bottom:10px">接続を確認しています…</div>
      <div id="muguetCloudFields" style="display:grid;gap:8px">
        <input id="muguetCloudNickname" type="text" autocomplete="nickname" maxlength="40" placeholder="アプリ内の表示名（任意・本名でなくてOK）" style="padding:12px;border:1px solid #d6e4dc;border-radius:12px;background:white;color:#30453a">
        <input id="muguetCloudEmail" type="email" autocomplete="username" placeholder="メールアドレス" style="padding:12px;border:1px solid #d6e4dc;border-radius:12px;background:white;color:#30453a">
        <input id="muguetCloudPassword" type="password" autocomplete="current-password" minlength="8" placeholder="パスワード（8文字以上）" style="padding:12px;border:1px solid #d6e4dc;border-radius:12px;background:white;color:#30453a">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="silver-action" id="muguetCloudSignup">新規登録</button>
          <button type="button" class="silver-action" id="muguetCloudLogin">ログイン</button>
          <button type="button" class="silver-action" id="muguetCloudReset">パスワード再設定</button>
        </div>
      </div>
      <div id="muguetCloudSignedIn" hidden style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <span id="muguetCloudAccountName" style="font-size:12px;color:var(--muted)"></span>
        <button type="button" class="silver-action" id="muguetCloudSync">今すぐ同期</button>
        <button type="button" class="silver-action" id="muguetCloudLogout">ログアウト</button>
      </div>
      <div id="muguetCloudProgress" style="font-size:11px;color:var(--muted);margin-top:9px"></div>
      <div hidden style="height:6px;border-radius:99px;background:#e6eee9;overflow:hidden;margin-top:5px"><div id="muguetCloudBar" style="height:100%;width:0;background:#a9cabb;transition:width .2s"></div></div>
      <p style="font-size:10px;color:var(--muted);line-height:1.6;margin:10px 0 0">※パスワードはこのアプリのログインにのみ使用します。秘密鍵はアプリに含めていません。50MBを超える音源は端末内に残し、クラウドにはアップロードしません。</p>`;
    const head = panel.querySelector('.settings-head');
    if (head && head.nextSibling) panel.insertBefore(section, head.nextSibling); else panel.appendChild(section);
    $('muguetCloudSignup').onclick = () => withButton('muguetCloudSignup', signUp);
    $('muguetCloudLogin').onclick = () => withButton('muguetCloudLogin', signIn);
    $('muguetCloudReset').onclick = () => withButton('muguetCloudReset', resetPassword);
    $('muguetCloudSync').onclick = () => withButton('muguetCloudSync', syncAll);
    $('muguetCloudLogout').onclick = () => withButton('muguetCloudLogout', signOut);
  }
  async function withButton(id, fn){ const b=$(id); if(b) b.disabled=true; try { await fn(); } catch(e) { console.error(e); setStatus(errorMessage(e), 'error'); } finally { if(b) b.disabled=false; } }
  function errorMessage(e){
    const m = safeText(e && (e.message || e.error_description || e));
    if (/Invalid login credentials/i.test(m)) return 'メールアドレスまたはパスワードを確認してください。';
    if (/Email not confirmed/i.test(m)) return '確認メールのリンクを開いてからログインしてください。';
    if (/muguet-audio|bucket/i.test(m)) return '音源保存先がまだ設定されていません。Supabase SQLの設定を確認してください。';
    if (/permission denied|42501|row-level security|RLS/i.test(m)) return 'データベース権限の設定が未完了です。Supabaseの同期用SQLを実行してください。';
    if (/duplicate key|unique constraint/i.test(m)) return '曲IDの重複を検出しました。既存データは消さずに停止しました。';
    return m || '処理に失敗しました。通信状態とSupabaseの設定を確認してください。';
  }
  async function signUp(){
    const email=$('muguetCloudEmail').value.trim(), password=$('muguetCloudPassword').value, nickname=$('muguetCloudNickname').value.trim();
    if (!email || !password) throw new Error('メールアドレスとパスワードを入力してください。');
    if (password.length < 8) throw new Error('パスワードは8文字以上にしてください。');
    setStatus('アカウントを作成しています…');
    const { data, error } = await ensureClient().auth.signUp({ email, password, options:{ data:{ display_name:nickname || 'Muguet Music' }, emailRedirectTo:window.location.origin } });
    if (error) throw error;
    $('muguetCloudPassword').value='';
    if (data.session) { currentUser=data.user; showSignedIn(); setStatus('アカウントを作成しました。クラウド同期を開始します。','ok'); await syncAll(); }
    else setStatus('確認メールを送信しました。メール内の確認リンクを開いてから、この画面でログインしてください。','ok');
  }
  async function signIn(){
    const email=$('muguetCloudEmail').value.trim(), password=$('muguetCloudPassword').value;
    if (!email || !password) throw new Error('メールアドレスとパスワードを入力してください。');
    setStatus('ログインしています…');
    const { data, error } = await ensureClient().auth.signInWithPassword({ email, password });
    if (error) throw error;
    $('muguetCloudPassword').value='';
    currentUser=data.user; showSignedIn(); await syncAll();
  }
  async function resetPassword(){
    const email=$('muguetCloudEmail').value.trim(); if(!email) throw new Error('先にメールアドレスを入力してください。');
    const { error } = await ensureClient().auth.resetPasswordForEmail(email, { redirectTo:window.location.origin }); if(error) throw error;
    setStatus('パスワード再設定メールを送信しました。','ok');
  }
  async function signOut(){ await ensureClient().auth.signOut(); currentUser=null; showSignedOut(); setStatus('ログアウトしました。端末内の曲はそのまま残っています。'); }
  function showSignedIn(){
    if ($('muguetCloudFields')) $('muguetCloudFields').hidden=true;
    if ($('muguetCloudSignedIn')) $('muguetCloudSignedIn').hidden=false;
    if ($('muguetCloudAccountName')) $('muguetCloudAccountName').textContent=(currentUser && currentUser.user_metadata && currentUser.user_metadata.display_name) || 'ログイン中';
  }
  function showSignedOut(){ if($('muguetCloudFields')) $('muguetCloudFields').hidden=false; if($('muguetCloudSignedIn')) $('muguetCloudSignedIn').hidden=true; }
  function scheduleSync(){
    if (!currentUser || suppressWatch || !navigator.onLine) return;
    clearTimeout(syncTimer); syncTimer=setTimeout(() => syncAll().catch(e => { console.warn('[Muguet cloud sync]',e); setStatus(errorMessage(e),'error'); }), 2200);
  }
  function watchLocalChanges(){
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value){
      if (this === localStorage && !suppressWatch && (key === 'muguetLibrary' || key === 'muguetFavorites' || key === 'muguetReleases')) {
        if (key === 'muguetReleases') {
          try { const next=JSON.parse(value); if(Array.isArray(next)){ const now=new Date().toISOString(); next.forEach(x=>{if(x && x.id)x.updatedAt=now;}); value=JSON.stringify(next); } } catch (_) {}
        }
        if (key === 'muguetLibrary') {
          try {
            const next=JSON.parse(value), old=JSON.parse(localStorage.getItem(key)||'[]'), oldMap=new Map(old.map(t=>[safeText(t.trackId),t]));
            const now=new Date().toISOString();
            for (const t of next) {
              const prev=oldMap.get(safeText(t.trackId));
              const comparable=x=>{ const y={...x}; delete y.updatedAt; delete y.cloudUpdatedAt; return JSON.stringify(y); };
              if (!prev || comparable(prev)!==comparable(t)) t.updatedAt=now;
            }
            value=JSON.stringify(next);
            if (typeof library !== 'undefined' && Array.isArray(library)) {
              const stamps=new Map(next.map(t=>[safeText(t.trackId),t.updatedAt]));
              library.forEach(t=>{ const stamp=stamps.get(safeText(t.trackId)); if(stamp)t.updatedAt=stamp; });
            }
          } catch (_) {}
        }
        const result=original.call(this,key,value); scheduleSync(); return result;
      }
      return original.call(this,key,value);
    };
  }
  async function init(){
    installUI();
    try {
      const c=ensureClient();
      const { data, error }=await c.auth.getSession(); if(error) throw error;
      currentUser=data.session && data.session.user;
      if(currentUser){ showSignedIn(); setStatus('ログイン済み。クラウド同期を確認しています…'); setTimeout(()=>syncAll().catch(e=>setStatus(errorMessage(e),'error')),700); }
      else { showSignedOut(); setStatus('ログインすると、スマホとPCのライブラリを同期できます。'); }
      c.auth.onAuthStateChange((_event, session)=>{
        currentUser=session && session.user;
        if(currentUser){ showSignedIn(); setTimeout(()=>syncAll().catch(e=>setStatus(errorMessage(e),'error')),500); }
        else showSignedOut();
      });
      watchLocalChanges();
      window.addEventListener('online', () => { if(currentUser) syncAll().catch(e=>setStatus(errorMessage(e),'error')); });
    } catch(e) { setStatus(errorMessage(e),'error'); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
