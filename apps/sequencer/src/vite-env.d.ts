/// <reference types="vite/client" />

declare module "virtual:yangxia-figures" {
  /** 仅供「今天」核对同版课程包及练前示意。 */
  export const previewPackage: string;
  export const previewDrawings: import("./figure/guide.ts").PreviewDrawing[];
  /** gzip 后的 motions.json（base64）；构建时没有动图数据就是空字符串。 */
  export const motionsGz: string;
  /** gzip 后的动画引擎 wasm（base64）。 */
  export const wasmGz: string;
  /** 第三方组件的版权和许可全文。 */
  export const notices: string;
}
