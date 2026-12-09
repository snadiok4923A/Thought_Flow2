export function photoFitSize(width,height,availableWidth,availableHeight,zoom=1){
  if(![width,height,availableWidth,availableHeight,zoom].every(v=>Number.isFinite(v)&&v>0))return null;
  const scale=Math.min(availableWidth/width,availableHeight/height)*zoom;
  return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))};
}
