/** A fixed bootstrap runs inside the opaque iframe; no Host callbacks enter its document. */
import { decodeText, encodeText } from './bytes.ts'

/** One statically declared local script or stylesheet, already read under the source file's authority. */
export interface HtmlAsset {
  readonly kind: 'script' | 'stylesheet'
  /** Original HTML attribute, not a Host absolute path. */
  readonly reference: string
  readonly data: Uint8Array<ArrayBuffer>
}

/**
 * Policy of the interactive preview document. `document.write` keeps the Document, so the policy also
 * governs the written file: inline and in-sandbox `blob:` scripts and styles run, while every network
 * fetch, nested frame, worker, form submission and `<base>` is refused. The iframe's `allow-scripts`-only
 * sandbox already denies top navigation and same-origin access.
 */
export const INTERACTIVE_PREVIEW_POLICY = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; "
  + "style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; "
  + "connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'"

/** Complete bytes for one document; dependencies are finite and never requested by iframe messages. */
export interface HtmlBundle {
  readonly data: Uint8Array<ArrayBuffer>
  readonly assets: readonly HtmlAsset[]
}

/**
 * Build the outer iframe document. Its resource URLs are created inside the sandbox,
 * because that opaque origin cannot load resource URLs created by the parent.
 * A `blob:` document also inherits the parent's Content Security Policy; when that policy admits
 * scripts by nonce, the parent's nonce is given to the bootstrap and to every `<script>` of the
 * written file, so the file's scripts run under both policies (inline event-handler attributes do not).
 * @param bundle - complete HTML bytes and optional static dependencies.
 * @param nonce - the parent document's script nonce, when its policy has one.
 * @returns bootstrap HTML; invalid UTF-8 throws before navigation.
 */
export function createHtmlDocument(bundle: HtmlBundle, nonce?: string): string {
  const attribute = nonce === undefined || !/^[\w+/=-]+$/u.test(nonce) ? '' : ` nonce="${nonce}"`
  const payload = encodeText(JSON.stringify({
    html: decodeText(bundle.data),
    assets: bundle.assets.map(asset => ({ kind: asset.kind, reference: asset.reference, text: decodeText(asset.data) })),
  }))
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${INTERACTIVE_PREVIEW_POLICY}"><script${attribute}>(()=>{
const bytes=data=>Uint8Array.from(atob(data),character=>character.charCodeAt(0));
const text=data=>new TextDecoder('utf-8',{fatal:true}).decode(bytes(data));
const bundle=JSON.parse(text("${payload}"));
const nonce=document.currentScript&&document.currentScript.nonce;
let html=bundle.html;
if(bundle.assets.length||nonce){
  const parsed=new DOMParser().parseFromString(html,'text/html');
  for(const asset of bundle.assets){
    const script=asset.kind==='script';
    const url=URL.createObjectURL(new Blob([asset.text],{type:script?'application/javascript':'text/css'}));
    const attribute=script?'src':'href';
    for(const element of parsed.querySelectorAll(script?'script[src]':'link[rel~="stylesheet" i][href]')){
      if(element.getAttribute(attribute)===asset.reference)element.setAttribute(attribute,url);
    }
  }
  if(nonce)for(const element of parsed.querySelectorAll('script'))element.setAttribute('nonce',nonce);
  html='<!doctype html>'+parsed.documentElement.outerHTML;
}
document.open();document.write(html);document.close();
})()</script>`
}
