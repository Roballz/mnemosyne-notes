// Stored references, permission sets, snapshots and material versions use the
// original encoded key. Convert only structured IDs crossing the model boundary.
function convert(id,display){
    if(typeof id!=='string'||!id.startsWith('world:'))return id;
    const suffix=/:new:entry-[\w-]+$/.exec(id) || /:\d+$/.exec(id);
    if(!suffix||suffix.index<=6)return id;
    try{
        const name=decodeURIComponent(id.slice(6,suffix.index).replace(/%(?![\da-f]{2})/gi,'%25'));
        // Keep literal escape sequences distinct from legacy IDs, and make
        // the same spelling safe in both XML attributes and JSON catalogs.
        const book=display?name.replace(/%(?=[\da-f]{2})|[&"<>\r\n]/gi,c=>encodeURIComponent(c)):encodeURIComponent(name);
        return 'world:'+book+suffix[0];
    }catch{return id;}
}
export const modelId=id=>convert(id,true);
export const storedId=id=>convert(id,false);

export function mapReportIds(report,convertId=modelId){
    if(!report)return report;
    const result={...report};
    for(const key of ['cleared','retained'])if(report[key])result[key]=report[key].map(row=>
        Array.isArray(row.into)?{...row,into:row.into.map(convertId)}:row);
    if(report.closed)result.closed=report.closed.map(row=>({...row,id:convertId(row.id)}));
    return result;
}
