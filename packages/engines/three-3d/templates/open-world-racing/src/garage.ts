// Collision dimensions are metres from the player's origin. A positive
// offset points toward the nose. Only the shell is solid, excluding mirrors.
const circle=(offset:number,radius:number,side=0)=>({offset,radius,side})
const stock={
 walls:[-1.35,0,1.35].map(z=>circle(z,1.05)),
 traffic:[-1.25,0,1.25].map(z=>circle(z,.95)), trafficRadius:.96
}
// The Vesper is already in metres, with +Z at the front. Fit the end
// circles to the lip of the splitter and the rear of the diffuser.
const halfWidth=1.068
const shell=[-2.3502+halfWidth,0,2.423-halfWidth].map(z=>circle(z,halfWidth))
// The nose and tail have broad shoulders. Support their corners on
// angled impacts without extending the straight-on stopping distance.
for(const side of [-.47,.47]){
 shell.push(circle(1.85,.53,side),circle(-1.79,.53,side))
}
const vesper={walls:shell,traffic:shell,trafficRadius:1.01}
const gt={power:11.3,top:66,turn:2.06,grip:8.7,tone:1}
export const garage=[
 {name:'SHIRO GT',slot:'shiro',hull:stock,...gt},
 {name:'KASAI RS',slot:'kasai',hull:stock,power:10.2,top:72,turn:1.94,grip:7,tone:1.26},
 {name:'VESPER',slot:'vesper',hull:vesper,...gt}
]
export const VESPER=2
