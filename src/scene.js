import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export function createTown(container, onSelect) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#d7e7e5');
  scene.fog = new THREE.Fog('#d7e7e5', 65, 150);
  const camera = new THREE.PerspectiveCamera(42, 1, .1, 200);
  camera.position.set(45, 49, 56);
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.setAttribute('aria-label', '小镇三维世界');
  renderer.domElement.dataset.testid = 'town-canvas';
  container.append(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, -1); controls.enableDamping = true; controls.minDistance = 25; controls.maxDistance = 110; controls.maxPolarAngle = Math.PI / 2.15;
  scene.add(new THREE.HemisphereLight('#fff8e9', '#577f78', 2.5));
  const sun = new THREE.DirectionalLight('#fff6de', 3.5); sun.position.set(-20, 45, 15); sun.castShadow = true;
  sun.shadow.mapSize.set(2048,2048); Object.assign(sun.shadow.camera, {left:-40,right:40,top:40,bottom:-40}); scene.add(sun);
  const mesh = (geometry, color, x,y,z, parent=scene) => {const a=new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({color,roughness:.85}));a.position.set(x,y,z);a.castShadow=true;a.receiveShadow=true;parent.add(a);return a;};
  const box=(w,h,d,color,x,y,z,parent)=>mesh(new THREE.BoxGeometry(w,h,d),color,x,y,z,parent);
  box(54,.8,54,'#8eb69b',0,-.55,0);
  box(9,.08,52,'#d7d9d2',0,-.08,0);box(52,.09,7,'#d7d9d2',0,-.07,0);
  box(50,.05,1,'#eee9df',0,-.01,-5);box(1,.05,48,'#eee9df',6,-.01,0);
  mesh(new THREE.CylinderGeometry(6.7,6.7,.12,48),'#e7e7dd',0,.01,0);
  mesh(new THREE.CylinderGeometry(2.2,2.4,.65,32),'#a2b9b6',0,.35,0);
  const water=mesh(new THREE.CylinderGeometry(1.95,1.95,.1,32),'#6fb9c9',0,.72,0);
  mesh(new THREE.CylinderGeometry(.3,.55,1.4,16),'#e7e7df',0,1.3,0);
  const poi=[], labels=[];
  function sign(title,x,y,z) {
    const c=document.createElement('canvas');c.width=512;c.height=100;
    const ctx=c.getContext('2d');ctx.fillStyle='#f9fbf5';ctx.fillRect(0,0,512,100);ctx.fillStyle='#2d5148';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font='500 43px sans-serif';ctx.fillText(title,256,52);
    const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:new THREE.CanvasTexture(c),depthTest:false}));sprite.position.set(x,y,z);sprite.scale.set(8,1.56,1);scene.add(sprite);labels.push(sprite);
  }
  function building(id,title,x,z,color,roof) {
    const g=new THREE.Group();scene.add(g);g.userData={id,kind:'place'};
    const b=box(8,5.4,7.6,color,x,2.7,z-5,g);b.userData={id,kind:'place'};poi.push(b);
    const r=mesh(new THREE.ConeGeometry(6.7,3,4),roof,x,6.8,z-5,g);r.rotation.y=Math.PI/4;
    box(1.6,2.7,.18,'#395e58',x,1.35,z-1.1,g);
    for (const offset of [-2.5,2.5]) {box(1.3,1.6,.12,'#cee5e4',x+offset,3,z-1.12,g);box(1.5,.15,.25,'#f8f6e8',x+offset,2.15,z-1.05,g);}
    box(5,.12,1.3,'#e6e5db',x,.04,z-.5,g);sign(title,x,9.3,z-5);
  }
  building('hall','市政厅',-12,-11,'#e7dfd8','#739b95');
  building('hostel','青年旅社',12,-11,'#f0c5a0','#b77364');
  building('jobs','职业介绍所',-12,11,'#b1d0d1','#698b96');
  sign('河畔公园',14,5,14);
  for(let i=0;i<8;i++){const bed=box(1.25,.25,2,'#d0e7e0',8.4+i%4*2.35,.2,-8.6+Math.floor(i/4)*2.8);bed.visible=false;}
  const tree=(x,z,s=1)=>{const g=new THREE.Group();scene.add(g);box(.4,2.4,.4,'#a18c79',x,1.2,z,g);mesh(new THREE.IcosahedronGeometry(1.6*s,1),'#527e61',x,3*s,z,g);mesh(new THREE.IcosahedronGeometry(1.25*s,1),'#7a9c6e',x+.6,3.8*s,z,g);};
  for(const [x,z,s] of [[-22,-21,1],[-20,0,.9],[-22,20,1.2],[21,-21,1],[23,1,.85],[8,18,1.2],[18,21,1],[22,14,.9],[-6,21,.8]])tree(x,z,s);
  for (const [x,z] of [[9,11],[15,8],[-5,5],[5,-5]]) {box(3,.2,.9,'#c7a582',x,.8,z);for(const d of [-1,1])box(.15,.7,.6,'#536c60',x+d,.35,z);}
  new GLTFLoader().load(new URL('../assets/park-bench.glb', import.meta.url).href, gltf => {
    const bench=gltf.scene;
    bench.position.set(11,0,7);
    bench.traverse(o=>{if(o.isMesh){o.castShadow=true;o.receiveShadow=true;}});
    scene.add(bench);
    const size=new THREE.Box3().setFromObject(bench).getSize(new THREE.Vector3());
    renderer.domElement.dataset.asset=JSON.stringify({name:'sculta-park-bench',loaded:true,size:size.toArray(),meshes:bench.children.length});
  },undefined,()=>{renderer.domElement.dataset.asset=JSON.stringify({loaded:false});});
  box(3,.08,48,'#83bdc5',26,-.04,0);box(.2,.35,48,'#bbc7bd',24.5,.1,0);
  const residents=new Map();let frame=0;
  function residentLabel(name){const c=document.createElement('canvas');c.width=384;c.height=96;const ctx=c.getContext('2d');ctx.fillStyle='#ffffff';ctx.fillRect(0,0,384,96);ctx.fillStyle='#284a40';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font='600 34px sans-serif';ctx.fillText(name,192,48,370);const label=new THREE.Sprite(new THREE.SpriteMaterial({map:new THREE.CanvasTexture(c),depthTest:false}));label.position.set(0,3.4,0);label.scale.set(3.8,.95,1);label.renderOrder=10;return label;}
  function update(state) {
    const ids=new Set(state.bodies.map(p=>p.id));
    for(const [id,g] of residents)if(!ids.has(id)){scene.remove(g);residents.delete(id);}
    for(const p of state.bodies){let g=residents.get(p.id);if(!g){g=new THREE.Group();g.userData={id:p.id,kind:'person'};const color=p.role==='mayor'?'#477e75':'#bd667e';mesh(new THREE.CapsuleGeometry(.43,.7,5,10),color,0,1,0,g);mesh(new THREE.SphereGeometry(.35,16,12),'#edd4b9',0,1.92,0,g);const marker=mesh(new THREE.TorusGeometry(.7,.06,8,24),'#f8f5db',0,.07,0,g);marker.rotation.x=Math.PI/2;g.add(residentLabel(p.name));g.position.set(p.x,0,p.z);scene.add(g);residents.set(p.id,g);}g.userData.target=new THREE.Vector3(p.x,0,p.z);g.userData.online=p.presence==='online';g.children.forEach(c=>{c.material.transparent=true;c.material.opacity=g.userData.online?1:.4;});}
  }
  const raycaster=new THREE.Raycaster(),pointer=new THREE.Vector2();let down;
  renderer.domElement.addEventListener('pointerdown',e=>down=[e.clientX,e.clientY]);
  renderer.domElement.addEventListener('pointerup',e=>{if(!down||Math.hypot(e.clientX-down[0],e.clientY-down[1])>5)return;const r=renderer.domElement.getBoundingClientRect();pointer.set((e.clientX-r.left)/r.width*2-1,-(e.clientY-r.top)/r.height*2+1);raycaster.setFromCamera(pointer,camera);const hit=raycaster.intersectObjects([...poi,...residents.values()],true)[0];if(hit){let obj=hit.object;while(!obj.userData.id&&obj.parent)obj=obj.parent;if(obj.userData.id)onSelect(obj.userData);}});
  const resize=()=>{const {width,height}=container.getBoundingClientRect();renderer.setSize(width,height);camera.aspect=width/height;camera.updateProjectionMatrix();};new ResizeObserver(resize).observe(container);resize();
  function animate(){frame++;water.rotation.y+=.003;for(const g of residents.values()){g.position.lerp(g.userData.target,.16);if(g.userData.online)g.children[0].rotation.z=Math.sin(frame*.025)*.018;}controls.update();renderer.render(scene,camera);renderer.domElement.dataset.frames=String(frame);requestAnimationFrame(animate);}animate();
  return {update,focusPerson(id){const g=residents.get(id);if(g){controls.target.copy(g.position);camera.position.copy(g.position).add(new THREE.Vector3(14,18,20));}},home(){camera.position.set(45,49,56);controls.target.set(0,0,-1);},zoom(d){camera.position.sub(controls.target).multiplyScalar(d).add(controls.target);},renderer};
}
