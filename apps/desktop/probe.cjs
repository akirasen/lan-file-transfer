const e=require('electron'); console.log('from probe:', typeof e, typeof e.app); if (e.app) { e.app.whenReady().then(()=>{ console.log('READY'); e.app.quit(); }); } else process.exit(7);
