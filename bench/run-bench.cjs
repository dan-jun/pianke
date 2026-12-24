'use strict';
const interval=require('../structures/interval-index.cjs'), inverted=require('../structures/inverted-index.cjs'), heap=require('../structures/heap.cjs');
const {createUnionFind}=require('../structures/union-find.cjs'), {createGraph}=require('../structures/graph.cjs');
const {tokensOf}=require('../search.cjs');
function rng(seed){return()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};}
function measure(fn){fn();const a=[];for(let i=0;i<3;i++){const t=performance.now();fn();a.push(performance.now()-t);}return a.sort((x,y)=>x-y)[1];}
function row(name,n,slow,fast){const a=measure(slow),b=measure(fast);console.log(`| ${name} | ${n} | ${a.toFixed(2)} | ${b.toFixed(2)} | ${(a/b).toFixed(2)} |`);}
console.log('| 场景 | 规模 n | 朴素 ms | 自研 ms | 加速比 |\n| --- | ---: | ---: | ---: | ---: |');
for(const n of [1000,10000,100000]){const cues=Array.from({length:n},(_,i)=>({start:i*2,end:i*2+1})),q=Array.from({length:2000},rng(n)).map(x=>x*n*2),x=interval.build(cues);row('字幕定位',n,()=>{for(const t of q)cues.find(c=>c.start<=t&&t<c.end);},()=>{for(const t of q)x.locate(t);});}
// 对照使用相同分词和 BM25 参数，对所有文档评分后排序。
for(const n of [1000,10000,100000]){const rand=rng(10),vocab=Array.from({length:2000},(_,i)=>String.fromCharCode(0x4e00+Math.floor(i/50))+String.fromCharCode(0x5000+i%50));const docs=Array.from({length:n},(_,id)=>({id,text:Array.from({length:4+Math.floor(rand()*7)},()=>vocab[Math.floor(rand()*2000)]).join(''),projectTitle:'课程'}));const x=inverted.build(docs),queryTerms=Array.from({length:5},()=>vocab[Math.floor(rand()*2000)]),queries=Array.from({length:20},(_,i)=>queryTerms[i%5]);const prepared=docs.map(d=>{const text=tokensOf(d.text),title=tokensOf(d.projectTitle),counts=Object.create(null);for(const t of text)(counts[t]||(counts[t]=[0,0]))[0]++;for(const t of title)(counts[t]||(counts[t]=[0,0]))[1]++;return {counts,length:Math.max(1,text.length+title.length)};});const df=Object.create(null);let avg=0;for(const d of prepared){avg+=d.length;for(const t of Object.keys(d.counts))df[t]=(df[t]||0)+1;}avg/=n;row('全库检索',n,()=>{for(const q of queries){const terms=[...new Set(tokensOf(q))],out=[];for(let i=0;i<n;i++){const d=prepared[i],norm=1.2*(.25+.75*d.length/avg);let score=0;for(const t of terms){const c=d.counts[t];if(c){const idf=Math.log(1+(n-df[t]+.5)/(df[t]+.5));score+=idf*((c[0]?c[0]*2.2/(c[0]+norm):0)+.35*(c[1]?c[1]*2.2/(c[1]+norm):0));}}if(score>0)out.push({i,score});}out.sort((a,b)=>b.score-a.score||a.i-b.i);out.slice(0,20);}},()=>{for(const q of queries)x.search(q);});}
const rand=rng(30),values=Array.from({length:100000},rand);
row('Top-K（K=64）',100000,()=>{const a=[];for(const v of values){a.push(v);a.sort((x,y)=>x-y);if(a.length>64)a.shift();}},()=>{const h=heap.createMinHeap();for(const v of values){heap.push(h,v);if(heap.size(h)>64)heap.pop(h);}});
const n=100000,pairs=Array.from({length:n},()=>[Math.floor(rand()*n),Math.floor(rand()*n)]);
row('并查集',n,()=>{const labels=Int32Array.from({length:n},(_,i)=>i);for(const [a,b] of pairs){const x=labels[a],y=labels[b];if(x!==y)for(let i=0;i<n;i++)if(labels[i]===y)labels[i]=x;void labels[a];}},()=>{const u=createUnionFind(n);for(const [a,b] of pairs){u.union(a,b);u.find(a);}});
// Matrix too large: per-node Map stores edges; scan all nodes to simulate a matrix row.
const nodes=50000,edges=200000,g=createGraph(),matrix=Array.from({length:nodes},()=>new Map());
for(let i=0;i<nodes;i++)g.addNode(i);
for(let i=0;i<edges;i++){const a=i%nodes,b=(a+1+Math.floor(i/nodes))%nodes;g.addEdge(a,b);matrix[a].set(b,true);matrix[b].set(a,true);}
row('图 BFS（矩阵行扫描）',`${nodes} / ${edges}`,()=>{const seen=new Uint8Array(nodes),q=[0];seen[0]=1;for(let h=0;h<q.length;h++){const line=matrix[q[h]];for(let j=0;j<nodes;j++)if(!seen[j]&&line.has(j)){seen[j]=1;q.push(j);}}},()=>g.bfs(0));
