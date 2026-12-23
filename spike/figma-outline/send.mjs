// SPIKE: one command to the probe plugin.  node send.mjs <command> [params JSON]
const [,,command,p="{}"]=process.argv;const ws=new WebSocket("ws://localhost:3999"),id="a"+Date.now();let s=0,t=performance.now();setTimeout(()=>{console.log("timeout");process.exit(1)},60000);
ws.onopen=()=>ws.send(JSON.stringify({type:"join",channel:"devprobe1"}));ws.onmessage=e=>{const d=JSON.parse(e.data),m=d.message;if(d.type==="system"&&!s){s=1;t=performance.now();ws.send(JSON.stringify({id,type:"message",channel:"devprobe1",message:{id,command,params:JSON.parse(p)}}))}
if(m&&m.id===id&&(m.result||m.error)){if(m.result&&m.result.rows)m.result.rows=m.result.rows.length;console.log(Math.round(performance.now()-t)+" ms",JSON.stringify(m.result||m.error).slice(0,4000));process.exit(0)}}
