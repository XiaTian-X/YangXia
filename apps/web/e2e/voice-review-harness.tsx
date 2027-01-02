// 本地组件夹具，无管理员、请求或上传。父组件故意在重绘时替换回调函数。
import { render } from "preact";
import { useState } from "preact/hooks";
import { VoiceReview } from "../src/pages/VoiceReview.tsx";
import { useReviewPlayer } from "../src/pages/voice-review/useReviewPlayer.ts";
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

function ShortWindowHarness() {
  const player = useReviewPlayer();
  const [heard, setHeard] = useState(false);
  const play = (frames: number) => player.play({ samples: new Float32Array(22050) }, 0, () => setHeard(true),
    { start: 0.5, end: frames / 22050, rate: 22050 });
  return <main>
    <button onClick={() => play(22050)}>试听后半秒</button>
    <button onClick={() => play(22051)}>超出一个采样点</button>
    <output>{heard ? "播完" : "未播完"}</output>
    {player.error && <p role="alert">{player.error}</p>}
  </main>;
}

render(document.body.hasAttribute("data-short-window") ? <ShortWindowHarness /> : <ReviewHarness />, document.body);
