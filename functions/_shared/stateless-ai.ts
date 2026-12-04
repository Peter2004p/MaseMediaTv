export interface StatelessAIEnv { GROQ_API_KEY?:string; OPENAI_API_KEY?:string; GEMINI_API_KEY?:string; }
export async function statelessReply(env:StatelessAIEnv,prompt:string,systemPrompt="You are MaseNet Assistant. Be concise, accurate, and helpful. Do not claim MaseNet hosts or stores media. MaseNet uses external sources and does not keep user accounts or conversation history."){
 const input=prompt.trim().slice(0,3000);if(!input)return "Please send a question.";
 if(env.GROQ_API_KEY||env.OPENAI_API_KEY){
  const groq=Boolean(env.GROQ_API_KEY),key=groq?env.GROQ_API_KEY!:env.OPENAI_API_KEY!;
  const endpoint=groq?"https://api.groq.com/openai/v1/chat/completions":"https://api.openai.com/v1/chat/completions";
  const response=await fetch(endpoint,{method:"POST",headers:{"Authorization":"Bearer "+key,"Content-Type":"application/json"},body:JSON.stringify({model:groq?"llama-3.3-70b-versatile":"gpt-4o-mini",messages:[{role:"system",content:systemPrompt},{role:"user",content:input}],temperature:0.3,max_tokens:500})});
  if(!response.ok)throw new Error("AI provider unavailable");
  const data=await response.json() as {choices?:Array<{message?:{content?:string}}>} ;
  return String(data.choices?.[0]?.message?.content||"I could not prepare an answer just now. Please try again.").slice(0,3500);
 }
 if(env.GEMINI_API_KEY){
  const endpoint="https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key="+encodeURIComponent(env.GEMINI_API_KEY);
  const response=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({systemInstruction:{parts:[{text:systemPrompt}]},contents:[{role:"user",parts:[{text:input}]}],generationConfig:{temperature:0.3,maxOutputTokens:500}})});
  if(!response.ok)throw new Error("AI provider unavailable");
  const data=await response.json() as {candidates?:Array<{content?:{parts?:Array<{text?:string}>}}>} ;
  return String(data.candidates?.[0]?.content?.parts?.map(x=>x.text||"").join("")||"I could not prepare an answer just now. Please try again.").slice(0,3500);
 }
 return "MaseNet Assistant is temporarily unavailable. Please try again later.";
}
