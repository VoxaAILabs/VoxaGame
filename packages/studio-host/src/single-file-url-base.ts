// Both inline loaders need a hierarchical base before they can resolve module and
// asset URLs. Opaque URLs such as about:srcdoc and blob: have no directory.
export const SINGLE_FILE_URL_BASE = String.raw`var baseDir,rootOrigin;
  function setUrlBase(href){
    baseDir=new URL(".",href).href;
    var winDrive=/^file:\/\/\/[A-Za-z]:\//.exec(baseDir);
    rootOrigin=winDrive?winDrive[0]:new URL("/",href).href;
  }
  try{setUrlBase(window.location.href);}
  catch(e){setUrlBase("pm-singlefile-asset:/index.html");}`;
