// entryDayNotice 在每个原题和提示之间用空格、每组之间用换行分隔，最后一行是恢复要求。
// 仅改变排版，未识别出边界时整行照录，不删节或折叠。
export function EntryDayNotice({ text }: { text: string }) {
  return (
    <div class="entry-safety">
      {text.split("\n").map((line, i) => {
        const end = line.indexOf("？");
        const split = end < 0 ? -1 : line.indexOf(" ", end);
        return (
          <p key={i}>
            {split > 0 ? (
              <>
                <strong>{line.slice(0, split)}</strong> <span>{line.slice(split + 1)}</span>
              </>
            ) : (
              line
            )}
          </p>
        );
      })}
    </div>
  );
}
