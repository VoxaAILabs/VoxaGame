// Y-up, +Z faces the player. Articulated local mesh sections in metres.
export function raider(){
 const parts:any[]=[]
 let p:any
 function bone(name:any,x:number,y:number,z:number,parent=''){p={name,t:[x,y,z],parent,pos:[],rgb:[],idx:[]};parts.push(p)}
 const shell=0x555954,web=0x323533,pad=0x232728,suit=0x686964,boot=0x202127,red=0xe54823,tape=0xf2a356,iron=0x2b3437
 function loft(col:any,rows:any,k=2,n=12){
   const b=p.pos.length/3
   const pow=(v:any)=>Math.sign(v)*Math.pow(Math.abs(v),2/k)
   for(const [i,[y,w,h=w,x=0,z=0,v=1]] of rows.entries()){
     for(let a=0;a<n;a++){
       const t=(a+.5)*Math.PI*2/n,j=b+i*n+a,l=b+i*n+(a+1)%n
       p.pos.push(x+w*pow(Math.cos(t)),y,z+h*pow(Math.sin(t)))
       for(const s of [16,8,0])p.rgb.push(Math.pow(((col>>s)&255)/255,2.2)*v)
       if(i)p.idx.push(j-n,j,l-n,j,l,l-n)
       if(a>0&&a<n-1){if(!i)p.idx.push(b,j,l);if(i===rows.length-1)p.idx.push(j-a,l,j)}
     }
   }
 }
 function form(c:any,x:number,y:number,z:number,w:number,h:number,d:any,k=5){
   loft(c,[[-.5,.8],[-.42,1],[.4,1],[.5,.86]].map(([a,v])=>[y+a*h,w*.5*v,d*.5*v,x,z,a<0?.75:1]),k)
 }
 function limb(c:any,a:any,b:any,r:number,s:any){
  loft(c,[[0,.7],[.12,1],[.38,.92],[.48,.99],[.61,.86],[.87,1],[1,.68]].map(([f,u])=>[a[1]+(b[1]-a[1])*f,u*(r+(s-r)*f),u*(r+(s-r)*f),a[0]+(b[0]-a[0])*f,a[2]+(b[2]-a[2])*f,u*u]),2.6)
 }
 bone('Core',0,.89,0)
 form(web,0,.01,0,.385,.25,.27,3)
 form(boot,0,.06,0,.417,.085,.306)
 for(const i of [-1,1]){
   form(shell,i*.21,.033,-.04,.094,.14,.176)
   bone('Hip'+(i+1),i*.126,0,0,'Core')
   limb(suit,[i*.03,-.456,.048],[0,.055,0],.089,.112)
   form(web,i*.095,-.23,.008,.086,.19,.16)
   form(shell,i*.104,-.178,.008,.088,.067,.18)
   form(pad,i*.019,-.322,.031,.202,.033,.194)
   bone('Knee'+(i+1),i*.03,-.404,.048,'Hip'+(i+1))
   limb(suit,[0,-.36,-.038],[0,.02,0],.071,.09)
   form(web,0,-.035,.06,.164,.195,.119,3)
   form(pad,0,-.035,.094,.135,.139,.074,3)
   for(let j=0;j<3;j++)form(shell,0,-.074+j*.033,.129,.098,.009,.009)
   form(boot,0,-.33,-.037,.164,.21,.174,3)
   form(boot,0,-.416,.019,.164,.133,.31,3)
   form(0x17191a,0,-.463,.019,.171,.045,.324)
   for(let j=0;j<5;j++)form(web,0,-.287-j*.021,.047+j*.008,.119,.011,.012)
   p=parts[0]
 }
 bone('Spine',0,.07,0,'Core')
 loft(suit,[[0,.157,.105],[.18,.176,.131],[.374,.224,.141],[.462,.236,.124],[.514,.112,.093]],3)
 form(web,0,.27,-.01,.401,.393,.34)
 form(pad,0,.284,.155,.346,.333,.058)
 for(let j=0;j<6;j++)form(shell,0,.152+j*.05,.185,.33,.024,.015)
 form(web,0,.26,-.211,.336,.401,.173)
 form(pad,0,.261,-.287,.29,.294,.087)
 form(red,0,.298,-.331,.163,.039,.008)
 for(let j=-1;j<=1;j++){
  form(pad,j*.101,.184,.199,.082,.205,.052)
  form(shell,j*.101,.148,.218,.095,.158,.071)
  form(web,j*.101,.184,.251,.092,.033,.01)
 }
 form(pad,0,.496,.026,.253,.122,.221,3)
 for(const i of [-1,1]){
  form(shell,i*.149,.405,.087,.075,.203,.183)
  const elbow=i===1?[.303,.097,.226]:[-.231,.129,.351], hand=i===1?[.088,.272,.355]:[.047,.32,.636]
  limb(suit,elbow,[i*.206,.412,.025],.082,.116)
  limb(shell,elbow,hand,.083,.059)
  form(pad,elbow[0],elbow[1],elbow[2],.159,.144,.16,3)
  form(red,i*.243,.325,.088,.209,.063,.223,3)
  form(tape,i*.245,.34,.09,.218,.014,.232,3)
  form(boot,hand[0],hand[1],hand[2],.131,.139,.115,3)
 }
 form(pad,.087,.361,.427,.092,.103,.687)
 form(web,.087,.372,.594,.099,.107,.298)
 form(iron,.087,.376,.786,.037,.036,.274)
 form(boot,.087,.376,.898,.046,.047,.099)
 form(iron,.087,.253,.501,.065,.22,.089)
 form(boot,.087,.438,.354,.078,.071,.116)
 form(red,.087,.435,.413,.047,.041,.005)
 bone('Head',.021,.492,.061,'Spine')
 loft(boot,[[0,.069,.085],[.051,.092,.111,0,.05],[.175,.114,.125,0,.05],[.268,.087,.101,0,.04]])
 form(pad,0,.151,.147,.231,.099,.098,3)
 form(0xb1461b,0,.158,.181,.207,.063,.046,3)
 form(tape,0,.173,.203,.159,.008,.006)
 loft(shell,[[.184,.131,.151,0,.036,.55],[.197,.143,.167,0,.036],[.259,.135,.157,0,.036],[.306,.098,.132,0,.039],[.328,.046,.066,0,.041]],2.45,16)
 form(web,0,.251,.196,.084,.089,.052)
 form(pad,0,.249,.229,.061,.069,.023)
 for(const i of [-1,1]){
  form(pad,i*.125,.13,.017,.057,.137,.111)
  form(web,i*.133,.142,.017,.061,.111,.085)
  form(web,i*.132,.222,.033,.031,.043,.178)
 }
 return parts
}
