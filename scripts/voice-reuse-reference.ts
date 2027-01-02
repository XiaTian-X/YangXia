// 唯一可复用的参照批次。仅存两份任务和交叉复核表的摘要，不存媒体或个人文件。
export const batch = {
  excluded: "9c06bbfc20bae89cfe144bfa6cebd402b7415960fd0a725c2e7fb84e31b0338f",
  evidence: "39cf0c5b090a459de82d39f17b96834e919f6ab3f0a84a99a07fc3c0951a15a3",
  male: "a49959bdd201142624d2f48ad5c344af4eb83b6baabc52f41f58a8334d613d1b",
  female: "6ffb1979cbeb3b0816d3775d074043d3475b65fc3638d31816a829c96923f144",
} as const;
