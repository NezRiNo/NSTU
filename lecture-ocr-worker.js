import { ONNXPaddleOCR } from 'https://cdn.jsdelivr.net/npm/onnx-ocr-js@0.0.6/+esm';
import { load as parseYaml } from 'https://cdn.jsdelivr.net/npm/js-yaml@4.1.0/+esm';
import cvReadyPromise from 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.11.0-release.1/+esm';
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/+esm';

const MODEL_ROOT='https://huggingface.co/metrika-labs/PP-OCRv6_tiny_rec_cyrillic_onnx/resolve/main/';
const MODEL_URLS={
 detection:'https://raw.githubusercontent.com/403323726/PP-OCRv5/master/det/ch_PP-OCRv5_det_mobile.onnx',
 recognition:MODEL_ROOT+'inference.onnx',
 dictionary:MODEL_ROOT+'inference.yml'
};
let engine=null;
let textSystem=null;
let cv=null;
let initialization=null;

function status(message){self.postMessage({type:'status',message:message})}
async function fetchAsset(url,label){
 status(label+'…');
 const response=await fetch(url,{mode:'cors',credentials:'omit'});
 if(!response.ok)throw new Error(label+': HTTP '+response.status);
 const buffer=await response.arrayBuffer();
 if(!buffer.byteLength)throw new Error(label+': получен пустой файл');
 return new Uint8Array(buffer);
}
async function initialize(){
 if(initialization)return initialization;
 initialization=(async function(){
  status('Загрузка OpenCV…');
  cv=await cvReadyPromise;
  if(!cv||!cv.Mat||!cv.matFromImageData)throw new Error('OpenCV.js не инициализировался');
  ort.env.wasm.wasmPaths='https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist/';
  ort.env.wasm.numThreads=1;
  status('Загрузка русской модели PP-OCRv5…');
  const assets=await Promise.all([
   fetchAsset(MODEL_URLS.detection,'Загрузка детектора текста'),
   fetchAsset(MODEL_URLS.recognition,'Загрузка русской модели распознавания'),
   fetchAsset(MODEL_URLS.dictionary,'Загрузка словаря')
  ]);
  const modelConfig=parseYaml(new TextDecoder('utf-8').decode(assets[2]));
  const characters=modelConfig&&modelConfig.PostProcess&&modelConfig.PostProcess.character_dict;
  if(!Array.isArray(characters)||characters.length<100)throw new Error('В конфигурации PP-OCRv6 не найден полный символьный словарь');
  const dictionary=characters.join('\n');
  engine=new ONNXPaddleOCR({
   use_angle_cls:false,
   rec_image_shape:[3,48,640],
   rec_algorithm:'SVTR_LCNet',
   rec_batch_num:4,
   drop_score:0.25,
   det_limit_type:'max',
   limit_side_len:1280
  });
  status('Инициализация нейросети…');
  textSystem=await engine.init({
   cv:cv,
   ort:ort,
   det_model_array_buffer:assets[0],
   rec_model_array_buffer:assets[1],
   cls_model_array_buffer:null,
   rec_char_dict:dictionary
  });
  status('Русская модель готова');
  return true;
 })().catch(function(error){initialization=null;throw error});
 return initialization;
}
async function recognize(blob){
 await initialize();
 status('Подготовка фотографии…');
 const bitmap=await createImageBitmap(blob);
 try{
  const scale=Math.min(1,2200/Math.max(bitmap.width,bitmap.height));
  const width=Math.max(1,Math.round(bitmap.width*scale));
  const height=Math.max(1,Math.round(bitmap.height*scale));
  if(typeof OffscreenCanvas==='undefined')throw new Error('Этот браузер не поддерживает обработку фото в фоновом потоке');
  const canvas=new OffscreenCanvas(width,height);
  const context=canvas.getContext('2d',{willReadFrequently:true});
  if(!context)throw new Error('Не удалось подготовить изображение');
  context.fillStyle='#fff';context.fillRect(0,0,width,height);
  context.drawImage(bitmap,0,0,width,height);
  const imageData=context.getImageData(0,0,width,height);
  const rgba=cv.matFromImageData(imageData);
  const bgr=new cv.Mat();
  try{
   cv.cvtColor(rgba,bgr,cv.COLOR_RGBA2BGR);
   status('Распознавание текста PP-OCRv5…');
   const result=await engine.ocr(textSystem,bgr,true,true,false);
   const lines=(result&&result[0]?result[0]:[]).map(function(item){
    return {text:String(item&&item[1]?item[1][0]||'':'' ).trim(),score:Number(item&&item[1]?item[1][1]||0:0)};
   }).filter(function(item){return item.text});
   const text=lines.map(function(item){return item.text}).join('\n');
   const confidence=lines.length?lines.reduce(function(sum,item){return sum+item.score},0)/lines.length:0;
   return {text:text,confidence:confidence,lines:lines.length};
  }finally{rgba.delete();bgr.delete()}
 }finally{bitmap.close()}
}
self.onmessage=async function(event){
 const data=event.data||{};
 try{
  if(data.type==='init'){await initialize();self.postMessage({type:'ready'});return}
  if(data.type==='recognize'){
   const result=await recognize(data.blob);
   self.postMessage({type:'result',id:data.id,text:result.text,confidence:result.confidence,lines:result.lines});
  }
 }catch(error){
  const message=error&&error.message?error.message:String(error);
  if(data.type==='init')self.postMessage({type:'init-error',message:message});
  else self.postMessage({type:'error',id:data.id,message:message});
 }
};
