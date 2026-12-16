// Both ranges use UTF-16 offsets into the untouched original and current draft.
// Context never overlaps adjacent slices, even when the gap is short.
const context=56;
function clip(text,limit,fromEnd){
    let lines=0;
    for(let i=0;i<limit;i++){
        const at=fromEnd?text.length-i-1:i;
        if(text[at]==='\n'&&++lines===3)return fromEnd?at+1:boundary(text,at);
    }
    return boundary(text,fromEnd?text.length-limit:limit);
}
function boundary(text,at){
    return /[\uDC00-\uDFFF]/.test(text[at])||text[at-1]==='\r'&&text[at]==='\n'?at-1:at;
}
export function diffSlices(segments){
    const slices=[];
    let old=0,next=0,part;
    function append(type,text){
        if(text)part.segments.push({type,text});
        if(type!=='add')old+=text.length;
        if(type!=='remove')next+=text.length;
    }
    function start(){part={oldStart:old,start:next,segments:[]};}
    function finish(){
        if(!part)return;
        part.oldEnd=old;part.end=next;slices.push(part);part=null;
    }
    for(const [index,{type,text}] of segments.entries()){
        const last=index===segments.length-1;
        if(type==='same'&&(!part||last||text.length>=64||text.length>=20&&text.includes('\n'))){
            const half=part&&!last?Math.floor(text.length/2):text.length;
            const left=part?clip(text,Math.min(context,half),false):0;
            const right=last?text.length:clip(text,Math.min(context,half),true);
            if(part){append(type,text.slice(0,left));finish();}
            old+=right-left;next+=right-left;
            if(!last){start();append(type,text.slice(right));}
        }else{
            if(!part)start();
            append(type,text);
        }
    }
    finish();
    return slices;
}
