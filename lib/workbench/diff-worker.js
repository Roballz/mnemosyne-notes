// Patience-style line anchors plus common edges inside a changed line.
// Bounded recursion and output keep long setting cards away from quadratic LCS.
export function diffText(before,after,compact=false){
    const output=[];
    const add=(type,text)=>{if(!text)return;const last=output.at(-1);if(last?.type===type)last.text+=text;else output.push({type,text});};
    // Line anchors miss multiple edits in one paragraph or repeated lines.
    // Look for a short shared run after each mismatch, with a global work cap.
    let probes=compact?512:2048;
    function resume(a,b){
        const window=b.slice(0,4096);
        for(let i=0;i+32<=Math.min(4096,a.length)&&probes>0;i+=i<64?1:16){
            probes--;
            const j=window.indexOf(a.slice(i,i+32));
            if(j<0)continue;
            let x=i,y=j;
            while(x&&y&&a[x-1]===b[y-1]){x--;y--;}
            if(low(a,x)){x++;y++;}
            return [x,y];
        }
    }
    const low=(text,i)=>text.charCodeAt(i)>=0xDC00&&text.charCodeAt(i)<=0xDFFF;
    function edges(a,b){
        let s=0;
        while(s<a.length&&s<b.length&&a[a.length-1-s]===b[b.length-1-s])s++;
        if(s&&low(a,a.length-s))s--;
        const tail=a.slice(a.length-s);
        a=a.slice(0,a.length-s);b=b.slice(0,b.length-s);
        while(a||b){
            let p=0;
            while(p<a.length&&p<b.length&&a[p]===b[p])p++;
            if(p&&low(a,p))p--;
            add('same',a.slice(0,p));a=a.slice(p);b=b.slice(p);
            const anchor=a.length>=64&&b.length>=64&&output.length<1500&&resume(a,b);
            if(!anchor){add('remove',a);add('add',b);break;}
            const [x,y]=anchor;
            add('remove',a.slice(0,x));add('add',b.slice(0,y));
            a=a.slice(x);b=b.slice(y);
        }
        add('same',tail);
    }
    function walk(a,b,depth=0){
        let p=0,s=0;while(p<a.length&&p<b.length&&a[p]===b[p])p++;
        while(s<a.length-p&&s<b.length-p&&a[a.length-1-s]===b[b.length-1-s])s++;
        add('same',a.slice(0,p).join(''));
        const x=a.slice(p,a.length-s),y=b.slice(p,b.length-s);
        if(!x.length)add('add',y.join(''));
        else if(!y.length)add('remove',x.join(''));
        else if(depth>8||x.length*y.length<2||output.length>1500)edges(x.join(''),y.join(''));
        else{
            const positions=new Map(),counts=new Map();
            x.forEach((t,i)=>positions.set(t,positions.has(t)?-1:i));
            y.forEach(t=>counts.set(t,(counts.get(t)||0)+1));
            const pairs=[];y.forEach((t,j)=>{const i=positions.get(t);if(i>=0&&counts.get(t)===1)pairs.push({i,j,prev:-1});});
            const tails=[];
            pairs.forEach((v,k)=>{let l=0,r=tails.length;while(l<r){const m=(l+r)>>1;if(pairs[tails[m]].i<v.i)l=m+1;else r=m;}v.prev=l?tails[l-1]:-1;tails[l]=k;});
            const anchors=[];let k=tails.at(-1);while(k!=null&&k>=0){anchors.push(pairs[k]);k=pairs[k].prev;}anchors.reverse();
            if(!anchors.length)edges(x.join(''),y.join(''));
            else{let i=0,j=0;for(const v of anchors){walk(x.slice(i,v.i),y.slice(j,v.j),depth+1);add('same',x[v.i]);i=v.i+1;j=v.j+1;}walk(x.slice(i),y.slice(j),depth+1);}
        }
        if(s)add('same',a.slice(a.length-s).join(''));
    }
    if(before===after)return [{type:'same',text:before}];
    if(before.length+after.length>1000000)return [{type:'remove',text:before},{type:'add',text:after}];
    if(compact){edges(before,after);return output;}
    walk(before.match(/[^\n]*\n|[^\n]+$/g)||[],after.match(/[^\n]*\n|[^\n]+$/g)||[]);
    return output;
}
if(typeof self!=='undefined'&&typeof document==='undefined')self.onmessage=event=>{
    const {id,before,after}=event.data;
    self.postMessage({id,segments:diffText(before,after)});
};
