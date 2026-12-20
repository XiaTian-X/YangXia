// 本地组件夹具，无管理员、请求或上传。父组件故意在重绘时替换回调函数。
import { render } from "preact";
import { useState } from "preact/hooks";
import { VoiceReview } from "../src/pages/VoiceReview.tsx";
import "../src/styles.css";

function ReviewHarness() {
  const [wav, setWav] = useState<Blob | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [visible, setVisible] = useState(true);
  return <main class="card">
    {visible && <VoiceReview disabled={disabled} onReady={value => {
      setWav(value);
      Object.assign(window, { reviewedWav: value });
    }} />}
    <output data-testid="result">{wav ? wav.type + " " + wav.size : "空"}</output>
    <button type="button" onClick={() => setDisabled(x => !x)}>切换禁用</button>
    <button type="button" onClick={() => setVisible(x => !x)}>切换页面</button>
  </main>;
}

render(<ReviewHarness />, document.body);
