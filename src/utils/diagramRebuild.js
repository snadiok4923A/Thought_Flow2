export function diagramPresets(){
  return {
    firewall:{name:"Firewall / network",nodes:"internet | 1 | Internet | blue\nfirewall | 2 | Firewall | orange\nnetwork | 3 | Protected Internal Network\\nComputers • Servers • Database | green",edges:"internet > firewall | Safe traffic | green\ninternet > firewall | Harmful traffic (blocked) | red | blocked\nfirewall > network | Allowed | green"},
    cia:{name:"CIA triad",nodes:"c | 1 | Confidentiality | blue\ni | 2 | Integrity | green\na | 2 | Availability | orange",edges:"c > i\nc > a\ni > a"},
    nist:{name:"NIST cloud model",nodes:"root | 1 | NIST Cloud Model | blue\nfeatures | 2 | Essential characteristics | blue\nservices | 2 | Service models | green\ndeploy | 2 | Deployment models | orange\nf | 3 | On-demand self-service\\nBroad network access\\nResource pooling\\nRapid elasticity\\nMeasured service | blue\ns | 3 | SaaS\\nPaaS\\nIaaS | green\nd | 3 | Public cloud\\nPrivate cloud\\nCommunity cloud\\nHybrid cloud | orange",edges:"root > features\nroot > services\nroot > deploy\nfeatures > f\nservices > s\ndeploy > d"},
    serviceModels:{"name":"IaaS / PaaS / SaaS","nodes":"iaas | 1 | IaaS | neutral\npaas | 1 | PaaS | neutral\nsaas | 1 | SaaS | neutral\niaaslayers | 2 | Applications\\nData\\nRuntime\\nMiddleware\\nOperating system\\nVirtualization\\nServers\\nStorage\\nNetworking | blue\npaaslayers | 2 | Applications\\nData\\nRuntime\\nMiddleware\\nOperating system\\nVirtualization\\nServers\\nStorage\\nNetworking | green\nsaaslayers | 2 | Applications\\nData\\nRuntime\\nMiddleware\\nOperating system\\nVirtualization\\nServers\\nStorage\\nNetworking | orange\niaasscope | 3 | User manages applications, data, runtime, middleware and OS | neutral\npaasscope | 3 | User manages applications and data | neutral\nsaasscope | 3 | Provider manages the full stack | neutral","edges":"iaas > iaaslayers\npaas > paaslayers\nsaas > saaslayers\niaaslayers > iaasscope\npaaslayers > paasscope\nsaaslayers > saasscope"},
    flow:{name:"Custom flowchart",nodes:"a | 1 | Start | blue\nb | 2 | Process | green\nc | 3 | Result | orange",edges:"a > b\nb > c"}
  };
}

export function parseDiagram(nodesText,edgesText){
  const colors=new Set(["blue","green","orange","red","neutral"]);
  const nodes=[],edges=[],ids=new Set(),rows=new Map();
  if(String(nodesText).length>12000||String(edgesText).length>12000)throw Error("Diagram text is too long.");
  for(const line of String(nodesText).split(/\r?\n/).filter(x=>x.trim())){
    const parts=line.split("|").map(x=>x.trim());
    if(parts.length<3||parts.length>4)throw Error("Node format: id | row | text | color");
    const [id,row,label,tone="neutral"]=parts;
    if(!/^[a-zA-Z][\w-]{0,30}$/.test(id)||ids.has(id)||!/^[1-8]$/.test(row)||!label||label.length>240||!colors.has(tone))throw Error("Invalid node: "+line);
    const n={id,row:Number(row),label:label.replace(/\\n/g,"\n"),tone};
    ids.add(id);nodes.push(n);const group=rows.get(n.row)||[];group.push(n);rows.set(n.row,group);
    if(group.length>4||nodes.length>24)throw Error("Use up to 4 boxes per row and 24 boxes total.");
  }
  if(!nodes.length)throw Error("Add at least one box.");
  for(const line of String(edgesText).split(/\r?\n/).filter(x=>x.trim())){
    const [route,label="",tone="neutral",style=""]=line.split("|").map(x=>x.trim());
    const match=/^([a-zA-Z][\w-]*)\s*>\s*([a-zA-Z][\w-]*)$/.exec(route);
    if(!match||!ids.has(match[1])||!ids.has(match[2])||match[1]===match[2]||!colors.has(tone)||!["","blocked"].includes(style)||label.length>90||line.split("|").length>4)throw Error("Invalid connection: "+line);
    edges.push({from:match[1],to:match[2],label,tone,blocked:style==="blocked"});
    if(edges.length>40)throw Error("Use up to 40 connections.");
  }
  return {nodes,edges,rows:[...rows.values()].sort((a,b)=>a[0].row-b[0].row)};
}

function wrapDiagramText(ctx,text,maxWidth){
  const lines=[];
  for(const paragraph of text.split("\n")){
    let line="";
    for(const word of paragraph.split(/\s+/).filter(Boolean)){
      const next=line?line+" "+word:word;
      if(ctx.measureText(next).width<=maxWidth){line=next;continue;}
      if(line){lines.push(line);line="";}
      for(const char of word){
        if(line&&ctx.measureText(line+char).width>maxWidth){lines.push(line);line="";}
        line+=char;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function renderDiagram(canvas,diagram){
  const palette={blue:["#e0edff","#1d4ed8","#102b60"],green:["#dcfce7","#16803d","#14532d"],orange:["#ffedd5","#c2410c","#7c2d12"],red:["#fee2e2","#b91c1c","#7f1d1d"],neutral:["#f1f5f9","#64748b","#1e293b"]};
  const width=1800,padding=76,gap=42,rowGap=120;
  const ctx=canvas.getContext("2d");
  if(!ctx)throw Error("Canvas unavailable.");
  const maxColumns=Math.max(...diagram.rows.map(r=>r.length));
  const boxW=Math.min(1040,Math.floor((width-2*padding-(maxColumns-1)*gap)/maxColumns));
  const positions=new Map();
  let y=padding;
  ctx.font="600 32px Arial, sans-serif";
  for(const row of diagram.rows){
    const wrapped=row.map(n=>wrapDiagramText(ctx,n.label,boxW-56));
    const h=Math.max(102,...wrapped.map(lines=>lines.length*43+48));
    const start=(width-row.length*boxW-(row.length-1)*gap)/2;
    row.forEach((n,i)=>positions.set(n.id,{...n,x:start+i*(boxW+gap),y,w:boxW,h,lines:wrapped[i]}));
    y+=h+rowGap;
  }
  const height=y-rowGap+padding;
  if(height>7200)throw Error("Diagram too tall; shorten box text.");
  canvas.width=width;canvas.height=height;
  ctx.fillStyle="#ffffff";ctx.fillRect(0,0,width,height);
  ctx.lineJoin="round";ctx.lineCap="round";
  const pairCounts=new Map();
  for(const edge of diagram.edges){
    const a=positions.get(edge.from),b=positions.get(edge.to);
    const same=a.y===b.y,forward=b.y>a.y;
    const key=edge.from+">"+edge.to;
    const count=pairCounts.get(key)||0;pairCounts.set(key,count+1);
    const total=diagram.edges.filter(e=>e.from===edge.from&&e.to===edge.to).length;
    const offset=(count-(total-1)/2)*Math.min(220,a.w/2);
    let x1,y1,x2,y2;
    if(same){const right=b.x>a.x;x1=right?a.x+a.w:a.x;y1=a.y+a.h/2;x2=right?b.x:b.x+b.w;y2=b.y+b.h/2;}
    else{x1=a.x+a.w/2+offset;y1=forward?a.y+a.h:a.y;x2=b.x+b.w/2+offset;y2=forward?b.y:b.y+b.h;}
    if(edge.blocked){x2=x1+(x2-x1)*.85;y2=y1+(y2-y1)*.85;}
    const color=palette[edge.tone][1];
    ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=5;
    ctx.setLineDash(edge.blocked?[14,12]:[]);
    ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();ctx.setLineDash([]);
    if(edge.blocked){
      ctx.beginPath();ctx.arc(x2,y2,18,0,Math.PI*2);ctx.fill();
      ctx.strokeStyle="#fff";ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(x2-7,y2-7);ctx.lineTo(x2+7,y2+7);ctx.moveTo(x2+7,y2-7);ctx.lineTo(x2-7,y2+7);ctx.stroke();
    }else{
      const angle=Math.atan2(y2-y1,x2-x1);
      ctx.beginPath();ctx.moveTo(x2,y2);ctx.lineTo(x2-21*Math.cos(angle-.5),y2-21*Math.sin(angle-.5));ctx.lineTo(x2-21*Math.cos(angle+.5),y2-21*Math.sin(angle+.5));ctx.closePath();ctx.fill();
    }
    if(edge.label){
      ctx.font="600 25px Arial, sans-serif";ctx.textAlign="center";ctx.textBaseline="middle";
      const mx=(x1+x2)/2+(same?0:offset<0?-80:80),my=(y1+y2)/2+(same?-27:0);
      const tw=ctx.measureText(edge.label).width;
      ctx.fillStyle="#fff";ctx.fillRect(mx-tw/2-8,my-18,tw+16,36);
      ctx.fillStyle=color;ctx.fillText(edge.label,mx,my);
    }
  }
  for(const n of positions.values()){
    const [bg,border,fg]=palette[n.tone];ctx.fillStyle=bg;ctx.strokeStyle=border;ctx.lineWidth=4;
    ctx.beginPath();ctx.roundRect(n.x,n.y,n.w,n.h,24);ctx.fill();ctx.stroke();
    ctx.font="600 32px Arial, sans-serif";ctx.fillStyle=fg;ctx.textAlign="center";ctx.textBaseline="middle";
    n.lines.forEach((line,i)=>ctx.fillText(line,n.x+n.w/2,n.y+n.h/2+(i-(n.lines.length-1)/2)*43));
  }
  return {width,height};
}
