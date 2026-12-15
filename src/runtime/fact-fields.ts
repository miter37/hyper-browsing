/**
 * Literal field names work in any language. These small equivalence groups are
 * for common cross-language requests. Do not infer a measure from a related one.
 */
const groups = [
  'price|current price|판매가|가격|현재 가격|현재가|판매 가격',
  'list price|regular price|정가|정상가', 'sale price|discounted price|할인가',
  'shipping cost|shipping fee|delivery fee|배송비|배송료|배송 요금',
  'product number|article number|item number|제품 번호|상품 번호|품번',
  'sku|제품 코드|상품 코드', 'model number|model no.|모델 번호|모델명',
  'dimensions|measurements|치수|크기|제품 크기', 'width|가로|너비|폭', 'height|높이',
  'length|길이', 'depth|깊이', 'weight|무게|중량',
  'thickness|두께', 'vertical size|세로', 'duration|소요 시간|소요시간',
  'storage|저장 공간|저장 용량', 'screen|display|화면|디스플레이',
  'resolution|해상도', 'screen size|display size|화면 크기',
  'video playback|동영상 재생|비디오 재생', 'audio playback|오디오 재생',
  'streamed video playback|streaming video playback|video playback (streamed)|video playback (streaming)|스트리밍 동영상 재생|동영상 재생 (스트리밍)',
  'updated|last updated|last update|most recently updated|최종 갱신일|최근 업데이트',
  'points|pts.|pts|포인트|득점', 'position|pos.|순위',
  'sensor|image sensor|이미지 센서|센서', 'effective pixels|유효 픽셀|유효 화소|유효화소수',
  'max image size|maximum image size|maximum photo resolution|최대 이미지 크기|최대 사진 해상도',
  'aperture|조리개', 'photo format|photo file format|사진 파일 형식',
  'material|materials|재료|소재|재질', 'medium|매체|작품 재료',
  'artist|작가|화가', 'object number|accession number|inventory number|소장품 번호|등록 번호',
  'year|연도', 'date|날짜', 'title|제목', 'author|authors|저자|저자명',
  'publisher|출판사', 'director|감독', 'developer|개발사', 'version|버전',
  'release date|released|출시일|발매일', 'published|publication date|출판일|발행일',
  'first release|first release date|initial release|first released|최초 출시일|첫 출시일',
  'final release|final release date|최종 릴리스 예정일|최종 릴리스|최종 출시일',
  'end of life|end-of-life|eol|지원 종료일', 'current minor|current minor version|현재 마이너 버전',
  'runtime|running time|상영 시간|러닝타임', 'total time|총 소요 시간|총 시간',
  'prep|prep time|preparation time|준비 시간', 'yield|완성 분량|분량', 'servings|인분',
  'rating|평점', 'critic score|critics score|평론가 점수|평론가 평점',
  'audience score|관객 점수|관객 평점', 'address|주소', 'hours|opening hours|영업 시간|운영 시간',
].map(line=>line.split('|'));
export const fieldKey=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\bno\.(?=\s|$)/g,'number').replace(/[\s‐‑–-]+/g,'').replace(/[:：]+$/,'');
const names=new Map(groups.flatMap(g=>g.map(s=>[fieldKey(s),g] as const)));

// Directional clues only. A screen can include its resolution and size, but
// none of those are interchangeable, and neither are vertical axes or prices.
const leads:Record<string,string[]>={
  thickness:['depth','깊이'], 'vertical size':['height','length','높이','길이'],
  resolution:['screen','display','화면'], 'screen size':['screen','display','화면'],
  'display type':['screen','display'], 'screen type':['screen','display'],
  'internal storage':['storage','저장 공간'], 'final position':['position','pos.'],
  'video streaming':['video playback (streamed)','streamed video playback'],
  'last admission':['last entry'], 'first entry':['first admission'],
  'sensor size':['image sensor','sensor','이미지 센서','센서'], '센서 크기':['image sensor','sensor','이미지 센서','센서'],
  dimensions:['width','height','depth','length','thickness','폭','너비','높이','두께','길이'],
};

export function fieldPlan(want:string[]) {
  return want.map(field=>{
    const labels=names.get(fieldKey(field)) || [field];
    const kind=labels[0];
    const panels:string[]=[];
    const nearby:string[]=[...(Object.hasOwn(leads,kind.toLowerCase())?leads[kind.toLowerCase()]:[])];
    // A qualified request may refer to only one part of a larger pair.
    // Keep the actual label and the entire value as evidence for inspection.
    if (!names.has(fieldKey(field))) {
      const tokens=field.toLowerCase().split(/[\s,/()]+/);
      for (const t of tokens) {
        if (tokens.length===1 || (t.length<4 && !/^[가-힣]{2,}$/.test(t))) continue;
        const group=names.get(fieldKey(t));
        if (group && !['date','year','title','name','dimensions','model number'].includes(group[0]))
          nearby.push(...group);
      }
    }
    if (['width','height','depth','length','weight','dimensions','material','product number','sku','model number'].includes(kind))
      panels.push('specifications','product details','product specifications','상세 정보','제품 정보','제품 사양');
    if (['width','height','depth','length'].some(k=>kind===k || nearby.includes(k))) {
      panels.push('dimensions','measurements','치수','크기');
      nearby.push('dimensions','measurements','치수','크기');
    }
    if (/\bpack(?:age|aging|aged)\b|포장|패키지/i.test(field))
      panels.push('packaging','package dimensions','포장','패키지');
    if (kind==='shipping cost') panels.push('shipping','delivery','shipping & returns','배송','배송 안내');
    if (kind==='price') nearby.push('list price','regular price','sale price','member price','original price','정가','할인가','회원가');
    if (/(?:^|\s)(?:price|prices|pricing|fee|fees|cost|rates?|admission)(?:$|\s)|요금|가격|입장료/i.test(field))
      panels.push('prices','pricing','rates','rates and fees','fees','요금','가격 안내');
    if (/arrival|duration|check.in|when to|arrive|도착|시간/i.test(field))
      panels.push('important information','essential information','visitor information','before you go','방문 안내','이용 안내');
    if (kind==='material') nearby.push('medium','매체');
    if (kind==='product number') nearby.push('sku','model number');
    // A date may include a range or a qualifier. Keep it verbatim as a lead.
    if (['제작 연도','제작 연대','제작연도','제작연대','year'].includes(kind)) nearby.push('date','dated','year');
    const primary=new Set(labels.map(fieldKey));
    return {field,labels,nearby:[...new Set(nearby)].filter(t=>!primary.has(fieldKey(t))),panels,kind,expandable:names.has(fieldKey(field))};
  });
}
