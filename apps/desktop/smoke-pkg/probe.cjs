console.log('HELLO-FROM-MAIN'); require('electron').app.whenReady().then(()=>{ console.log('READY'); require('electron').app.quit(); }).catch(e=>console.error('ERR',e));
