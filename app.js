// ============================================================
//  app.js ― プログラム本体（教員は触らなくてOK）
//  内容はすべて config.js から読み込みます
// ============================================================
import { connect } from 'MP_SDK';
import { SETTINGS, BUILDINGS as LOCAL_BUILDINGS } from './config.js';
import * as CONFIG_ALL from './config.js';
const SIGNS = CONFIG_ALL.SIGNS || {};   // 案内パネル画像の設定（無ければ何も出さない）

// ---------- 設定の読み込み ----------
// config.js の useSheet が true なら、スプレッドシートから読む。
// 読めなかったときは config.js の内容を使う。
let BUILDINGS = LOCAL_BUILDINGS;
let configNotice = "";
if (SETTINGS.useSheet) {
  try {
    const res = await fetch(SETTINGS.gasUrl + "?action=config&t=" + Date.now());
    const json = await res.json();
    if (json.error) throw new Error(json.error);
    if (!json.buildings || Object.keys(json.buildings).length === 0) {
      throw new Error("建物が1つも読み込めませんでした");
    }
    BUILDINGS = json.buildings;
    console.log("設定をスプレッドシートから読み込みました");
  } catch (e) {
    console.error("スプレッドシートの設定を読めませんでした:", e);
    configNotice = "スプレッドシートの設定を読めなかったため、config.js の内容を使っています（" + e.message + "）";
  }
}

const $ = (id) => document.getElementById(id);
const LETTERS = ["A", "B", "C", "D"];

// 問題ごとの配点を取得する
function getQuestionPoints(q) {
  const p = Number(q && q.points);
  return Number.isFinite(p) && p > 0 ? p : 1;
}

// 記述式の答え合わせ用：全角/半角・大文字/小文字・空白の違いを無視する
function normalizeText(s) {
  return String(s || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}
function textAnswers(q) {
  return (q.answers || (q.answer ? [q.answer] : [])).map(String);
}

// ---------- URLから建物・工程・編集モードを決める ----------
const params = new URLSearchParams(location.search);
const buildingId = params.get("building") || Object.keys(BUILDINGS)[0];
const building = BUILDINGS[buildingId];
const EDIT_MODE = params.get("edit") === "1";

// ---------- 状態 ----------
let studentInfo = { studentName: "", studentId: "" };
let mpSdk = null;
let currentPeriod = null;
let loadToken = 0;              // 工程を素早く切り替えたときの取り違え防止

// メインクイズの状態
let questions = [];
let currentQuestion = 0;
let correctCount = 0;
let answerResults = [];
let detailedAnswers = [];
let earnedScores = []; // 各問題で獲得した点数

// ============================================================
//  設定のチェック（書き間違いを画面に出す）
// ============================================================
function checkQuizList(list, where, warnings) {
  (list || []).forEach((q, i) => {
    const no = where + " 第" + (i + 1) + "問: ";
    if (!q.question) warnings.push(no + "question が空です");
    if (q.type === "essay") return;   // 長文記述（採点なし）は選択肢・正解が不要
    if (q.type === "text") {
      if (textAnswers(q).length === 0) warnings.push(no + "記述問題には answers（正解の候補）が必要です");
      return;
    }
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) {
      warnings.push(no + "options は2〜4個にしてください");
      return;
    }
    const valid = LETTERS.slice(0, q.options.length);
    if (!valid.includes(q.answer)) {
      warnings.push(no + "answer は " + valid.join("・") + " のどれかにしてください");
    }
  });
}

function validateBuilding(b) {
  const w = [];
  if (!Array.isArray(b.periods) || b.periods.length === 0) {
    w.push("periods が空です");
    return w;
  }
  const ids = new Set();
  b.periods.forEach((p) => {
    const pn = p.name || p.id || "(名前なしの期)";
    if (!p.id) w.push(pn + ": id がありません");
    if (ids.has(p.id)) w.push(pn + ": id「" + p.id + "」が他の期と重なっています");
    ids.add(p.id);
    if (!/^https?:\/\//.test(p.modelUrl || "")) w.push(pn + ": modelUrl が正しいアドレスではありません");
    checkQuizList(p.quiz, pn + " のメインクイズ", w);
    (p.tags || []).forEach((t, i) => {
      const tn = pn + " のタグ「" + (t.label || (i + 1) + "番目") + "」";
      ["x", "y", "z"].forEach((k) => {
        if (typeof t[k] !== "number") w.push(tn + ": " + k + " が数字ではありません");
      });
      checkQuizList(t.quiz, tn + " のクイズ", w);
    });
  });
  return w;
}

// ============================================================
//  回答の送信（Google Apps Script へ）
// ============================================================
function postResults(quizType, answers, attemptId) {
  if (!SETTINGS.gasUrl || !answers.length) return;
  const payload = {
    studentName: studentInfo.studentName,
    studentId: studentInfo.studentId,
    quizType: quizType,
    buildingId: buildingId,
    buildingName: building.name,
    periodId: currentPeriod ? currentPeriod.id : "",
    periodName: currentPeriod ? currentPeriod.name : "",
    attemptId: attemptId || "",
    answers: answers
  };
  fetch(SETTINGS.gasUrl, {
    method: "POST",
    mode: "no-cors",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload)
  }).catch((e) => console.error("クイズ結果の送信エラー:", e));
}

// 送信したら空にする（二重送信防止）
function sendMainResults(attemptId) {
  if (detailedAnswers.length === 0) return;
  postResults("メイン画面", detailedAnswers, attemptId);
  detailedAnswers = [];
}

// ============================================================
//  メインクイズ
// ============================================================
// ---------- 制限時間（クイズ全体）----------
const quizTimerEl = document.createElement("div");
quizTimerEl.style.cssText = "display:none; font-size:18px; font-weight:bold; margin:0 0 8px;";
$("quiz").insertBefore(quizTimerEl, $("question"));
let quizTimerId = null;
let questionAnswered = false;   // いまの問題に回答済みか

function stopQuizTimer() {
  if (quizTimerId) { clearInterval(quizTimerId); quizTimerId = null; }
  quizTimerEl.style.display = "none";
}

function startQuizTimer() {
  stopQuizTimer();
  const limit = Number(currentPeriod && currentPeriod.quizTimeLimit);
  if (!(limit > 0)) return;            // 設定がなければ時間無制限
  let left = limit;
  const draw = () => {
    const m = Math.floor(left / 60);
    const sec = String(left % 60).padStart(2, "0");
    quizTimerEl.textContent = "⏱ 残り " + m + ":" + sec;
    quizTimerEl.style.color = left <= 10 ? "#c00" : "#222";
  };
  quizTimerEl.style.display = "block";
  draw();
  quizTimerId = setInterval(() => {
    left--;
    if (left <= 0) timeUp();
    else draw();
  }, 1000);
}

// 時間切れ：まだ解いていない問題はすべて×にして、結果画面を出す
function timeUp() {
  stopQuizTimer();
  const from = questionAnswered ? currentQuestion + 1 : currentQuestion;
  for (let i = from; i < questions.length; i++) {
    const q = questions[i];
    if (q.type === "essay") {
      // 長文記述：入力途中の文章があればそれを記録、なければ未提出
      const ta = $("essayInput");
      recordEssay(q, (i === currentQuestion && ta) ? ta.value : "");
      continue;
    }
    answerResults.push("×");
    detailedAnswers.push({
      questionText: q.question,
      selectedAnswer: "（時間切れ・未回答）",
      selectedIndex: -1,
      correctAnswer: q.options[LETTERS.indexOf(q.answer)],
      isCorrect: false
    });
  }
  finishTest(true);
}

function showQuestion() {
  const q = questions[currentQuestion];

const questionEl = $("question");
questionEl.textContent = "Q. " + q.question;

const pointLabel = document.createElement("span");
pointLabel.style.cssText =
  "font-size:11px; color:#777; margin-left:8px; font-weight:normal;";
pointLabel.textContent = "（" + getQuestionPoints(q) + "点）";

questionEl.appendChild(pointLabel);

  const box = $("answers");
  box.innerHTML = "";
  box.style.display = "block";
  if (q.type === "essay") {
    // 長文記述（採点なし）
    const ta = document.createElement("textarea");
    ta.id = "essayInput";
    ta.rows = 7;
    // 文字数の上限（スプレッドシートの「文字数上限」。未設定なら1500字、最大2000字）
    const maxLen = q.maxLength > 0 ? Math.min(Number(q.maxLength), 2000) : 1500;
    ta.maxLength = maxLen;
    ta.placeholder = "ここに回答を入力してください（" + maxLen + "字まで）";
    ta.style.cssText = "display:block; width:260px; box-sizing:border-box; margin:8px 0; padding:8px; font-size:14px;";
    box.appendChild(ta);
    const counter = document.createElement("div");
    counter.style.cssText = "font-size:12px; text-align:right; width:260px; color:#555;";
    counter.textContent = "0 / " + maxLen + "字";
    ta.addEventListener("input", () => {
      counter.textContent = ta.value.length + " / " + maxLen + "字";
    });
    box.appendChild(counter);
    const submit = document.createElement("button");
    submit.textContent = "回答を提出";
    submit.addEventListener("click", () => {
      if (!ta.value.trim()) {
        $("result").textContent = "回答を入力してください";
        return;
      }
      submitEssay(q, ta.value);
    });
    box.appendChild(submit);
  } else {
    q.options.forEach((opt, i) => {
      const b = document.createElement("button");
      b.textContent = LETTERS[i] + "：" + opt;
      b.addEventListener("click", () => answer(i));
      box.appendChild(b);
    });
  }

  $("result").textContent = "";
  $("nextChoice").style.display = "none";
  $("nextQuestionButton").textContent = "次の問題";
  $("endTestButton").style.display = "";      // 右上の「テスト終了」を表示
  questionAnswered = false;
}

// 長文記述の回答を記録する（正解・不正解はつけない）
function recordEssay(q, text) {
  const t = String(text || "").trim();

  answerResults.push(t ? "提出済み" : "未提出");

  // AI採点が完了するまでは点数を未確定にする
  earnedScores[currentQuestion] = null;

  detailedAnswers.push({
    questionText: q.question,
    selectedAnswer: t || "（未提出）",
    correctAnswer: "",
    isCorrect: null,
    questionType: "長文記述"
  });
}

// 回答後に「次の問題」を出す。最後の問題のときだけ、同じ位置に「テスト終了」を出す
function showNextChoice() {
  const isLast = currentQuestion >= questions.length - 1;
  $("nextQuestionButton").textContent = isLast ? "テスト終了" : "次の問題";
  $("endTestButton").style.display = isLast ? "none" : "";   // 最後は右上のボタンを隠す
  $("nextChoice").style.display = "block";
}

function submitEssay(q, text) {
  questionAnswered = true;
  recordEssay(q, text);
  $("result").textContent = "提出しました ✅";
  $("answers").style.display = "none";
  showNextChoice();
}

function answer(selected) {
  questionAnswered = true;
  const q = questions[currentQuestion];
  const correctIndex = LETTERS.indexOf(q.answer);
  const isCorrect = selected === correctIndex;

  if (isCorrect) {
    $("result").textContent = "正解！🎉";
    correctCount++;
    answerResults.push("○");
  } else {
    $("result").textContent = "不正解！";
    answerResults.push("×");
  }

  // 正解なら設定された配点を獲得、不正解なら0点
earnedScores[currentQuestion] =
  isCorrect ? getQuestionPoints(q) : 0;

  detailedAnswers.push({
    questionText: q.question,
    selectedAnswer: q.options[selected],
    selectedIndex: selected,
    correctAnswer: q.options[correctIndex],
    isCorrect: isCorrect
  });

  $("answers").style.display = "none";
  showNextChoice();
}

$("nextQuestionButton").addEventListener("click", () => {
  // 最後の問題のあとは「テスト終了」ボタンなので、結果画面へ進む
  if (currentQuestion >= questions.length - 1) {
    finishTest(false);
    return;
  }
  currentQuestion++;
  showQuestion();
});

// 結果画面から解説の場所へ移動した後に、結果画面へ戻るためのボタン
function reopenBtn() {
  let b = $("reopenResultButton");
  if (!b) {
    b = document.createElement("button");
    b.id = "reopenResultButton";
    b.textContent = "テスト結果に戻る";
    b.addEventListener("click", () => {
      b.style.display = "none";
      $("resultScreen").style.display = "block";
    });
    $("matterportContainer").appendChild(b);
  }
  return b;
}

// 結果画面の「解説タブに移動」：その問題の解説の場所へ移動する
function goExplanation(q) {
  if (!mpSdk || !q || !q.sweepId) return;
  mpSdk.Sweep.moveTo(q.sweepId, {}).catch((e) => console.error("移動エラー:", e));
  $("resultScreen").style.display = "none";   // 結果画面を一時的に閉じて、場所が見えるようにする
  reopenBtn().style.display = "block";
}

// 制限時間（秒）を「〇分」「〇分〇秒」の文字にする
function formatLimit(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m > 0 && s > 0) return m + "分" + s + "秒";
  if (m > 0) return m + "分";
  return s + "秒";
}

function hideQuizIntro() {
  $("quizIntro").style.display = "none";
  $("quizMenu").classList.remove("hidePanel");
}

// ◇メニューの「確認テスト」→ まず案内を出す
$("testButton").addEventListener("click", () => {
  if (questions.length === 0) return;
  const limit = Number(currentPeriod && currentPeriod.quizTimeLimit);
  const introEl = $("quizIntroText");
  introEl.textContent = "";
  if (limit > 0) {
    introEl.append("確認テストを開始します。\n制限時間は");
    const red = document.createElement("span");
    red.style.color = "#d00";                 // 制限時間だけ赤文字
    red.textContent = formatLimit(limit);
    introEl.append(red, "です。");
  } else {
    introEl.append("確認テストを開始します。\n制限時間はありません。");
  }
  closeMainMenu();
  $("quizMenu").classList.add("hidePanel");   // メニューを一時的に隠す
  $("quizIntro").style.display = "block";
});

// 「確認テストを開始」→ カウントダウン開始＋クイズ表示
$("quizIntroStart").addEventListener("click", () => {
  hideQuizIntro();
  reopenBtn().style.display = "none";
  currentQuestion = 0;
  correctCount = 0;
  answerResults = [];
  detailedAnswers = [];
  earnedScores = questions.map(q => q.type === "essay" ? null : 0);
  $("quiz").style.display = "block";
  showQuestion();
  startQuizTimer();
});

// 「戻る」→ メニューに戻る
$("quizIntroBack").addEventListener("click", () => {
  hideQuizIntro();
  openMainMenu(true);   // カーソルがメニュー上にないので、固定して開いたままにする
});

// ---------- 自由記述のAI採点結果を、結果画面に表示する ----------
const ESSAY_MAX_SCORE = 10;
let essayPollId = 0;   // 新しい結果画面を開いたら、前の問い合わせを止めるための番号

function makeAttemptId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 3 | 8)).toString(16);
  });
}

// 結果画面の自由記述の下に、採点結果の枠を作る

function makeEssayBox(item, head, answerRow, questionNumber, questionIndex) {
  const box = document.createElement("div");

  box.style.cssText =
    "margin-top:8px; padding:8px 10px; background:#f3f6fa; border-radius:6px; font-size:14px; line-height:1.6;";

  // 採点結果が届いたときに更新する要素を保存
  box.resultHead = head;
  box.answerRow = answerRow;
  box.questionNumber = questionNumber;

  // 合計点に反映するため、問題番号を保存
  box.dataset.questionIndex = questionIndex;

  box.textContent = "🤖 AI採点中…（しばらくお待ちください）";
  item.appendChild(box);

  return box;
}




// 枠に、点数と講評・正答例を表示する
function showEssayGrade(box, r) {
  box.textContent = "";
  box.style.color = "";

  if (r && r.status === "完了") {

    // 見出しを「第4問 4/10点」のように変更
    box.resultHead.textContent =
      "第" + box.questionNumber + "問　" +
      r.score + "/" + (r.maxScore || ESSAY_MAX_SCORE) + "点";

    // 見出しを緑色にする
    box.resultHead.className = "resHead ok";

    // 自分の回答を緑色にする
    box.answerRow.style.color = "#16803c";

    // 0点の場合：正答例と復習メッセージを表示
    if (Number(r.score) === 0) {
      const answerTitle = document.createElement("div");
      answerTitle.style.cssText =
        "margin-top:8px; font-weight:bold;";
      answerTitle.textContent = "正答例";
      box.appendChild(answerTitle);

      const answerText = document.createElement("div");
      answerText.style.cssText =
        "margin-top:4px; white-space:pre-wrap; word-break:break-word;";
      answerText.textContent =
        r.modelAnswer || "正答例が登録されていません。";
      box.appendChild(answerText);

      const advice = document.createElement("div");
      advice.style.cssText =
        "margin-top:8px; white-space:pre-wrap; word-break:break-word;";
      advice.textContent =
        "説明タグで解説を確認し、もう一度内容を振り返ってみましょう！";
      box.appendChild(advice);

    } else if (r.feedback) {
// 講評を表示
const fb = document.createElement("div");
fb.style.cssText =
  "margin-top:8px; white-space:pre-wrap; word-break:break-word;";

// 青い背景の「講評」ラベル
const label = document.createElement("span");
label.textContent = "講評";
label.style.cssText =
  "display:inline-block; background:#dbeafe; color:#1d4ed8; " +
  "font-weight:bold; padding:2px 8px; border-radius:5px; " +
  "margin-right:6px;";

// 講評本文
const feedbackText = document.createElement("span");
feedbackText.textContent = r.feedback;

fb.appendChild(label);
fb.appendChild(feedbackText);
box.appendChild(fb);
    }

  } else if (r && r.status === "エラー") {
    box.textContent =
      "⚠ 採点できませんでした。担当の先生にお知らせください。";
    box.style.color = "#c00";

  } else {
    box.textContent =
      "🤖 AI採点中…（しばらくお待ちください）";
  }
}


// サーバーに、採点結果を数秒おきに問い合わせる
function startEssayPolling(attemptId, boxes) {
  const myId = ++essayPollId;
  const startedAt = Date.now();
  let wait = 3000;

  const tick = async () => {
    if (myId !== essayPollId) return;   // 新しい結果画面が開かれた
    try {
      const url = SETTINGS.gasUrl +
        "?action=essayResult" +
        "&attemptId=" + encodeURIComponent(attemptId) +
        "&studentId=" + encodeURIComponent(studentInfo.studentId) +
        "&t=" + Date.now();
      const res = await fetch(url);
      const json = await res.json();
      if (myId !== essayPollId) return;
      if (json.ok && Array.isArray(json.items) && json.items.length >= boxes.length) {

  boxes.forEach((b, i) => {
    const r = json.items[i];

    // AI採点の点数・講評を表示
    showEssayGrade(b, r);

    // 採点が完了した場合、該当する問題の点数を保存
    if (r.status === "完了") {
      const questionIndex = Number(b.dataset.questionIndex);
      earnedScores[questionIndex] = Number(r.score) || 0;
    }
  });

  // 記述問題の点数を含めて合計点を更新
  updateTotalScore();

  if (json.done) return;
}
    } catch (e) {
      console.error("採点結果の取得エラー:", e);
    }

    if (Date.now() - startedAt > 5 * 60 * 1000) {
      boxes.forEach((b) => {
        if (b.textContent.indexOf("採点中") >= 0) {
          b.textContent = "採点に時間がかかっています。結果は後ほど先生からお伝えします。";
        }
      });
      return;
    }
    wait = Math.min(wait + 1000, 8000);   // だんだん間隔を空ける（サーバーの負担を減らす）
    setTimeout(tick, wait);
  };

  setTimeout(tick, 2500);
}

// 各問題の獲得点数と満点を合計する
function updateTotalScore() {
  let earned = 0;
  let maxTotal = 0;
  let pending = false;

  questions.forEach((q, i) => {
    maxTotal += getQuestionPoints(q);

    if (earnedScores[i] === null || earnedScores[i] === undefined) {
      pending = true;
    } else {
      earned += Number(earnedScores[i]) || 0;
    }
  });

  $("score").textContent =
    "合計点　" + earned + " / " + maxTotal + "点" +
    (pending ? "（記述問題を採点中…）" : "");

  // 正答率は表示しない
  $("accuracy").style.display = "none";
}

function finishTest(timedOut) {
  essayPollId++;   // 前の結果画面の問い合わせを止める
  stopQuizTimer();
  $("quiz").style.display = "none";

  // 正解数・正答率は、○×がつく問題だけで計算する（長文記述は含めない）
updateTotalScore();

  const area = $("answerResults");
  area.innerHTML = "";
  if (timedOut) {
    const note = document.createElement("p");
    note.textContent = "⏰ 時間切れのため終了しました（未回答の問題は×です）";
    note.style.color = "#c00";
    area.appendChild(note);
  }

  const essayBoxes = [];   // 自由記述の採点結果を表示する枠（提出した順）

  answerResults.forEach((r, i) => {
    const q = questions[i];
    const item = document.createElement("div");
    item.className = "resItem";

    // 見出し：第◯問　○／×／提出済み
    const label = r === "提出済み" ? "提出済み（記述・AI採点）" : r;
    const head = document.createElement("div");
    head.className = "resHead " + (r === "○" ? "ok" : r === "×" ? "ng" : "na");
    head.textContent = "第" + (i + 1) + "問　" + label;
    item.appendChild(head);

    // 問題文（どの問題か分かるように）
    if (q) {
      const qt = document.createElement("div");
      qt.className = "resQ";
      qt.textContent = q.question;
      item.appendChild(qt);

      // 自分の回答（と、間違えたときは正解）を表示する
      const addAns = (label, text, cls) => {
  const row = document.createElement("div");
  row.className = "resAns " + (cls || "");

  const b = document.createElement("b");
  b.textContent = label + "：";

  row.appendChild(b);
  row.appendChild(document.createTextNode(text));
  item.appendChild(row);

  return row;
};
      const d = detailedAnswers[i];
      if (d) {
        if (q.type === "essay") {
  const answerRow = addAns("あなたの回答", d.selectedAnswer);
  essayBoxes.push(makeEssayBox(item, head, answerRow, i + 1, i));
        } else {
          const si = typeof d.selectedIndex === "number" ? d.selectedIndex : -1;
          const ci = LETTERS.indexOf(q.answer);
          const mine = si >= 0 ? LETTERS[si] + "　" + q.options[si] : "未回答（時間切れ）";
          addAns("あなたの回答", mine, r === "○" ? "ok" : "ng");
          if (r !== "○" && ci >= 0) addAns("正解", LETTERS[ci] + "　" + q.options[ci], "ok");
        }
      }

      // 解説の場所が設定されている問題だけ、ボタンを付ける
      if (q.sweepId) {
        const btn = document.createElement("button");
        btn.className = "resExplain";
        btn.type = "button";
        btn.textContent = "📍 第" + (i + 1) + "問の解説タブに移動";
        btn.addEventListener("click", () => goExplanation(q));
        item.appendChild(btn);
      }
    }
    area.appendChild(item);
  });

  // 回答を送信する（受験IDを付けて、あとで採点結果を問い合わせられるようにする）
  const attemptId = makeAttemptId();
  sendMainResults(attemptId);
  if (essayBoxes.length > 0) startEssayPolling(attemptId, essayBoxes);

  reopenBtn().style.display = "none";
  $("resultScreen").style.display = "block";
}

// 結果画面を閉じる
$("closeResultButton").addEventListener("click", () => {
  $("resultScreen").style.display = "none";
  $("quiz").style.display = "none";
  reopenBtn().style.display = "none";
});

// ============================================================
//  ◇メニュー
//  ・カーソルを合わせるだけで開いた場合：カーソルを外すと閉じる
//  ・アイコンをクリックして開いた場合：もう一度クリック、またはメニューの外をクリックするまで開いたまま（固定）
// ============================================================
let menuPinned = false;   // クリックで開いて固定されているか

function openMainMenu(pin) {
  $("quizMenu").classList.add("open");
  if (pin) menuPinned = true;
}

function closeMainMenu() {
  menuPinned = false;
  $("quizMenu").classList.remove("open");
  $("periodList").classList.remove("open");   // 次に開くときは、工程の一覧が閉じた状態から
}

// マウス：カーソルを合わせると開く。固定されていなければ、外すと閉じる
$("quizMenu").addEventListener("pointerenter", (e) => {
  if (e.pointerType !== "mouse" || $("quizMenu").classList.contains("hidePanel")) return;
  openMainMenu(false);
});
$("quizMenu").addEventListener("pointerleave", (e) => {
  if (e.pointerType !== "mouse" || menuPinned) return;
  closeMainMenu();
});

// アイコンのクリック／タップ：固定中なら閉じる。それ以外は開いて固定する
$("menuButton").addEventListener("click", () => {
  if ($("quizMenu").classList.contains("hidePanel")) return;
  if (menuPinned) closeMainMenu();
  else openMainMenu(true);
});

// メニューの外をクリック／タップしたら閉じる（ページ側）
document.addEventListener("pointerdown", (e) => {
  if (!menuPinned) return;
  if ($("quizMenu").contains(e.target)) return;
  closeMainMenu();
}, true);

// 3D画面（iframeの中）をクリックしたら閉じる
// iframeの中のクリックはこのページに届かないので、フォーカスがiframeに移ったことで検出する
window.addEventListener("blur", () => {
  setTimeout(() => {
    const a = document.activeElement;
    if (menuPinned && a && a.id === "showcase-iframe") closeMainMenu();
  }, 0);
});

// ============================================================
//  読み込み中・エラー表示
// ============================================================
function showOverlay(text, isError) {
  const el = $("loading");
  el.textContent = text + (isError ? "（クリックで閉じる）" : "");
  el.dataset.error = isError ? "1" : "";
  el.style.display = "flex";
}
function hideOverlay() {
  $("loading").style.display = "none";
}
$("loading").addEventListener("click", () => {
  if ($("loading").dataset.error === "1") hideOverlay();
});

// ============================================================
//  タグのパネル（画像／動画／クイズ）
//  Matterportのサンドボックスの中ではYouTubeが動かないため、
//  パネルは自前で作り、タグが選ばれたときに表示する。
//  上部のタブ（画像・動画・クイズ）は常に表示される。
// ============================================================
const PANEL_W = 300;   // 最初のファイルと同じ横幅   // パネルの大きさ(px)。画像・動画・クイズで共通
const DOCK_W = 360;   // Dock したときの横幅（高さは画面いっぱい）
const PANEL_H = 380;   // 説明文と16:9の動画が入る高さ（最初のファイルは300）

(function injectPanelStyle() {
  const st = document.createElement("style");
  st.textContent = `
  #tagPanel { display:none; position:absolute; top:15px; right:20px; z-index:1800;
    width:${PANEL_W}px; height:${PANEL_H}px; box-sizing:border-box; padding:14px;
    background:#000; color:#fff; border-radius:10px; font-family:sans-serif; flex-direction:column; }
  #tagPanel button { cursor:pointer; font-size:14px; padding:5px 10px; }
  /* Dock：3D画面を左に縮めて、右側に白いパネルを固定する */
  #matterportContainer.dockedMode #showcase-iframe { width:calc(100% - ${DOCK_W}px); }
  #tagPanel.docked { top:0; right:0; width:${DOCK_W}px; height:100%; border-radius:0; background:#fff; color:#222; }
  #tagPanel.docked .tpDesc { max-height:35%; border-top-color:#ccc; }
  #tagPanel.docked .tpTabs button.active { background:#222; color:#fff; }
  #tagPanel.docked .tpMsg { color:#c60; }
  #tagPanel .tpDockBtn { background:none; border:0; padding:4px 6px; color:#fff; display:flex; align-items:center; }
  #tagPanel .tpDockBtn:hover, #tagPanel.docked .tpDockBtn { color:#e0526e; }
  #tagPanel .tpNav { display:none; align-items:center; gap:6px; font-size:14px; }
  #tagPanel.docked .tpNav { display:flex; }
  #tagPanel .tpNav button { background:none; border:0; font-size:20px; line-height:1; padding:0 6px; color:inherit; }
  #tagPanel .tpHeadBtns { display:flex; gap:6px; }
  #tagPanel .tpHead { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-shrink:0; }
  #tagPanel .tpTitle { font-size:16px; font-weight:bold; }
  #tagPanel .tpTabs { display:flex; gap:5px; margin-bottom:12px; flex-shrink:0; }
  #tagPanel .tpTabs button { font-size:13.3333px; padding:1px 6px; }
  #tagPanel .tpTabs button.active { background:#fff; color:#000; font-weight:bold; }
  #tagPanel .tpBody { flex:1; min-height:0; position:relative; display:flex; flex-direction:column; }
  #tagPanel .tpDesc { flex-shrink:0; max-height:96px; overflow-y:auto; margin-top:12px;
    padding:14px 4px; border-top:1px solid #555; font-size:14.5px; line-height:1.8; white-space:pre-wrap; }
  #tagPanel .tpImgBox { position:relative; flex:1; min-height:0; width:100%; overflow:hidden; }
  #tagPanel .tpImgBox img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; }
  #tagPanel .tpRow { display:flex; justify-content:space-between; align-items:center; margin-top:8px; flex-shrink:0; font-size:14px; }
  #tagPanel .tpMsg { font-size:13px; color:#f90; margin:6px 0 0; }
  #tagPanel .tpVideo { width:100%; aspect-ratio:16/9; border:0; display:block; background:#111; }
    /* タグを開いているとき、ドックしていない状態で出る「‹ 1 of 4 ›」ボタン */
  #tagNavFloat { display:none; position:absolute; left:50%; top:20px; transform:translateX(-50%);
    z-index:1700; align-items:center; gap:14px; padding:6px 14px; border-radius:999px;
    background:rgba(60,60,60,.7); -webkit-backdrop-filter:blur(6px); backdrop-filter:blur(6px);
    color:#fff; font-size:18px; font-weight:normal;
    font-family:Georgia, "Yu Mincho", "游明朝", serif;
    text-shadow:1px 2px 4px rgba(0,0,0,.6);
    user-select:none; box-shadow:0 2px 8px rgba(0,0,0,.35); }
  #tagNavFloat button { background:none; border:0; color:inherit; font-family:inherit; font-size:26px; line-height:1;
    padding:0 8px; cursor:pointer; }
  #tagNavFloat button:hover { color:#ff6b8a; }
  #tagPanel .tpCap { flex-shrink:0; max-height:84px; overflow-y:auto; margin-top:8px; padding:2px 2px;
    font-size:14px; line-height:1.7; white-space:pre-wrap; word-break:break-word; }
  #tagPanel .tpDetail { flex:1; min-height:0; overflow-y:auto; padding:2px 6px 2px 2px;
    font-size:14.5px; line-height:1.9; white-space:pre-wrap; word-break:break-word; }
  #tagPanel .tpQuiz { overflow-y:auto; font-size:14px; line-height:1.6; padding:4px 8px 8px 4px; }
  #tagPanel .tpQuiz h3 { font-size:16px; margin:8px 0; }
  #tagPanel .tpQuiz p.q { font-size:14.5px; margin:0 0 10px; }
  #tagPanel .tpQuiz label { display:block; font-size:14px; margin:10px 0; }
  #tagPanel .tpQuiz .foot { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:14px; }
  #tagPanel .tpQuiz .res { font-size:18px; font-weight:bold; flex:1; }
  `;
  document.head.appendChild(st);
})();

const tagPanel = document.createElement("div");
tagPanel.id = "tagPanel";
$("matterportContainer").appendChild(tagPanel);

// ---- ドックしていないときの「‹ 1 of 4 ›」ボタン ----
const tagNavFloat = document.createElement("div");
tagNavFloat.id = "tagNavFloat";
tagNavFloat.innerHTML =
  '<button type="button" class="tnPrev" aria-label="前のタグ" title="前のタグ">‹</button>' +
  '<span class="tnCount"></span>' +
  '<button type="button" class="tnNext" aria-label="次のタグ" title="次のタグ">›</button>';
$("matterportContainer").appendChild(tagNavFloat);
tagNavFloat.querySelector(".tnPrev").addEventListener("click", () => gotoTag(-1));
tagNavFloat.querySelector(".tnNext").addEventListener("click", () => gotoTag(1));

// タグが開いていて、ドックしておらず、タグが2つ以上あるときだけ表示する
function updateFloatNav() {
  const show = panelTagId !== null && !panelDocked && panelTagList.length >= 2;
  tagNavFloat.style.display = show ? "flex" : "none";
  if (show) {
    tagNavFloat.querySelector(".tnCount").textContent =
      (panelTagList.indexOf(panelTagId) + 1) + " of " + panelTagList.length;
  }
}

let panelTagId = null;
let panelTagList = [];      // いまの工程のタグID（config.jsの並び順）
let panelTagMap = {};
let panelPeriod = null;
let panelDocked = false;    // Dock（画面の右側に固定）しているか
let panelSdk = null;

function mk(tagName, className, text) {
  const e = document.createElement(tagName);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

// Dock中は3D画面を縮めて、パネルを右側に固定する（パネルが閉じているときは元の大きさ）
function applyDock() {
  const on = panelDocked && panelTagId !== null;
  tagPanel.classList.toggle("docked", on);
  $("matterportContainer").classList.toggle("dockedMode", on);
  updateFloatNav();   // ドックしていないときのボタンを、出す／隠す／番号を更新する
}

// ---------- タグへの移動 ----------
// ・移動先：タグに sweepId があればその地点。なければ「タグに近い順で sweepRank 番目」（標準は1＝一番近い）
// ・移動方法：解説への移動（goExplanation）と同じ Sweep.moveTo(地点ID, {})
// ・移動後：タグが画面の正面に来るように向きを合わせる

const TAG_FACE_AFTER_MOVE = false;   // false にすると、向きの補正をしない
const TAG_FACE_X_RATIO = 0.35;   // 向きを合わせたとき、タグを画面の左から何割の位置に置くか（0.5＝中央、小さいほど左）
const TAG_FACE_SECONDS = 1.6;   // 視点を回す時間(秒)。移動（transitionTime: 1600）と同じにすると、同じ速さに感じる

let tagSweeps = [];   // 現在のモデルの全Sweep（地点）の一覧 [{id, position}]
let moveSeq = 0;      // 続けてタグを押したときに、前の補正を止めるための番号

function collectSweeps(c) {
  const list = [];

  const add = (key, s) => {
    if (s && s.position) {
      list.push({
        id: s.sid || s.id || key,
        sid: s.sid,
        position: s.position
      });
    }
  };

  if (c instanceof Map) {
    c.forEach((s, k) => add(k, s));
  } else {
    Object.keys(c || {}).forEach((k) => add(k, c[k]));
  }

  return list;
}

// タグに近い順に並べて、rank 番目（1＝一番近い）のSweepのIDを返す（見つからなければ ""）
function sweepIdByRank(t, rank) {
  if (!tagSweeps.length) return "";
  const sorted = tagSweeps
    .map((s) => {
      const dx = s.position.x - t.x;
      const dy = s.position.y - t.y;
      const dz = s.position.z - t.z;
      return { id: s.id, d: dx * dx + dy * dy + dz * dz };
    })
    .sort((a, b) => a.d - b.d);
  const n = Number(rank);
  const i = Math.max(0, Math.min((n >= 1 ? Math.floor(n) : 1) - 1, sorted.length - 1));
  return sorted[i].id;
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


// 移動先のSweepからタグの方向を計算する
function getTagRotation(t, sid) {

  // sid または id のどちらでもSweepを検索できるようにする
  const sweep = tagSweeps.find(
    (s) => s.id === sid || s.sid === sid
  );

  // Sweepの座標が取得できない場合
  if (!sweep || !sweep.position) {
    console.warn("Sweepの位置が見つかりません:", sid);
    return null;
  }

  const dx = t.x - sweep.position.x;
  const dy = t.y - sweep.position.y;
  const dz = t.z - sweep.position.z;

  // 水平方向の距離
  const horizontal = Math.sqrt(dx * dx + dz * dz);

  // タグの方向を向くための角度を計算
const pitch = Math.atan2(dy, horizontal) * 180 / Math.PI;

// 水平方向を180度反転させる
const yaw = Math.atan2(dx, -dz) * 180 / Math.PI + 180;

const rotation = {
  x: pitch,
  y: yaw
};

  console.log("タグの向きの計算結果:", {
    sweepId: sid,
    rotation: rotation
  });

  return rotation;
}

// 移動後：タグが画面の正面（左右の中央）に来るように向きを合わせる
async function faceTag(sdk, t, seq, tries) {
  await waitMs(500);                         // 移動後のカメラ情報が届くのを待つ
  if (seq !== moveSeq) return;               // その間に別のタグが押された
  const frame = $("showcase-iframe");
  const pose = signPose;
  if (!frame || !pose || !pose.position || !pose.rotation) return;
  if (/dollhouse|floorplan/i.test(String(pose.mode))) return;

  const size = { w: frame.clientWidth, h: frame.clientHeight };
  let c;
  try {
    c = sdk.Conversion.worldToScreen({ x: t.x, y: t.y, z: t.z }, pose, size);
  } catch (e) {
    console.error("タグの画面位置を計算できませんでした:", e);
    return;
  }

  // タグが背後にある：180度回して、もう一度確かめる
  if (c.z > 1) {
    if (tries >= 2) return;
    try {
      await sdk.Camera.setRotation({ x: pose.rotation.x, y: (pose.rotation.y + 180) % 360 });
    } catch (e) {
      console.error("向きの補正エラー:", e);
      return;
    }
    return faceTag(sdk, t, seq, tries + 1);
  }

      // タグが目標の位置（画面の左寄り）から大きくずれていたら、向きを合わせる
  const targetX = size.w * TAG_FACE_X_RATIO;
  if (Math.abs(c.x - targetX) > 15) {
    try {
      // 「見る点」を、タグから中央と目標の差だけ右にずらす。
      // こうすると、回転後にタグが目標の位置に来る
      const lookX = c.x + (size.w / 2 - targetX);
      await sdk.Camera.lookAtScreenCoords(lookX, size.h / 2);
    } catch (e) {
      console.error("向きの補正エラー:", e);
      return;
    }
    // 補正後にもう一度測って、まだずれていれば直す（最大2回）
    if (tries < 2) return faceTag(sdk, t, seq, tries + 1);
  }
}

// タグの場所へ移動してから、少し遅れて正面を向く
// タグの場所へ移動してから、タグが画面の正面に来るように向きを合わせる
// 移動が終わったあとに、タグが目標の位置に映る向きを計算して、1回だけ回す
async function faceTagOnce(sdk, t, seq) {
  await waitMs(200);                       // 到着後のカメラ情報が届くのを待つ
  if (seq !== moveSeq) return;             // 別のタグが押された

  const frame = $("showcase-iframe");
  const base = signPose;
  if (!frame || !base || !base.position || !base.rotation) return;
  if (/dollhouse|floorplan/i.test(String(base.mode))) return;

  const size = { w: frame.clientWidth, h: frame.clientHeight };
  const targetX = size.w * TAG_FACE_X_RATIO;
  const target = { x: t.x, y: t.y, z: t.z };
  const pitch = base.rotation.x;           // 上下の角度はそのままにする

  // 向き yaw のとき、タグが画面の左から何pxに映るか（背後なら null）
  const measure = (yaw) => {
    const pose = Object.assign({}, base, { rotation: { x: pitch, y: yaw } });
    try {
      const c = sdk.Conversion.worldToScreen(target, pose, size);
      return c.z > 1 ? null : c.x;
    } catch (e) {
      return null;
    }
  };

  let best = null;
  let bestErr = Infinity;
  const scan = (from, to, step) => {
    for (let a = from; a <= to; a += step) {
      const yaw = ((a % 360) + 360) % 360;
      const x = measure(yaw);
      if (x === null) continue;
      const err = Math.abs(x - targetX);
      if (err < bestErr) { bestErr = err; best = yaw; }
    }
  };

  scan(0, 359, 3);                         // 大まかに探す
  if (best === null) {
    console.warn("タグの向きを計算できませんでした:", t.label);
    return;
  }
  scan(best - 3, best + 3, 0.2);           // 細かく合わせる

  // 今の向きから目標の向きまでの角度（最短の回り方、0〜180度）
  let delta = Math.abs(((best - base.rotation.y) % 360 + 540) % 360 - 180);
  delta = Math.min(delta, 180);

  // その角度を TAG_FACE_SECONDS 秒で回り終える速さにする（遅すぎ・速すぎは避ける）
  const speed = Math.max(15, Math.min(150, delta / TAG_FACE_SECONDS));

  console.log("タグの正面へ回転します（1回）:", t.label,
    "向き:", best.toFixed(1), "角度:", delta.toFixed(0), "速さ:", speed.toFixed(0));
  try {
    await sdk.Camera.setRotation({ x: pitch, y: best }, { speed: speed });
  } catch (e) {
    console.error("向きの補正エラー:", e);
  }
}
// タグの場所へ移動してから、タグの正面を向く（回転は1回だけ）
function moveToTag(id, t) {
  const sdk = panelSdk;
  if (!sdk) return;

  const seq = ++moveSeq;

  // 移動先のSweep IDを取得
  const sid = t.sweepId || sweepIdByRank(t, t.sweepRank || 1);

  if (!sid) {
    console.warn("移動できるSweepが見つかりません:", t.label);
    return;
  }

  console.log("タグへの移動を開始:", t.label, "Sweep:", sid);

  sdk.Sweep.moveTo(sid, {
    transition: sdk.Camera.TransitionType.FLY,
    transitionTime: 1600
  })
    .then(async () => {
      console.log("タグへの移動が完了しました:", t.label);
      if (seq !== moveSeq) return;          // 別のタグが押された
      if (TAG_FACE_AFTER_MOVE) {
        await faceTagOnce(sdk, t, seq);     // タグの正面へ、1回だけ回す
        console.log("タグの正面に向きを合わせました:", t.label);
      }
    })
    .catch((e) => {
      console.error("タグへの移動・向き補正エラー:", e);
    });
}

// タグの場所へ移動して、そのタグの詳細パネルを開く
function openTagById(id, t, period) {
  moveToTag(id, t);
  openTagPanel(id, t, period);
}

// 「‹ 1 of 6 ›」：前後のタグへ移動してパネルを切り替える（最後の次は最初に戻る）
function gotoTag(delta) {
  const n = panelTagList.length;
  if (n < 2 || panelTagId === null) return;
  const i = panelTagList.indexOf(panelTagId);
  const id = panelTagList[(i + delta + n) % n];
  openTagById(id, panelTagMap[id], panelPeriod);
}

function closeTagPanel(alsoCloseTag) {
  const id = panelTagId;
  panelTagId = null;
  applyDock();
  tagPanel.style.display = "none";
  tagPanel.innerHTML = "";            // 動画のiframeも消えるので再生が止まる
  if (alsoCloseTag && id && panelSdk && panelSdk.Tag.close) {
    panelSdk.Tag.close(id).catch(() => {});
  }
}

function openTagPanel(tagId, t, period) {
  tagPanel.innerHTML = "";
  panelTagId = tagId;

  const images = t.images || [];
  const quiz = t.quiz || [];
  const detail = t.detail || "";
  const vid = t.videoId || "";   // タグごとの動画。なければ「動画」ボタンは出ない

  // ---- ヘッダー ----
  const head = mk("div", "tpHead");
  head.appendChild(mk("span", "tpTitle", t.label || ""));
  if (panelTagList.length >= 2) {
    const nav = mk("div", "tpNav");
    const prev = mk("button", "", "‹");
    const next = mk("button", "", "›");
    prev.title = "前のタグ";
    next.title = "次のタグ";
    prev.addEventListener("click", () => gotoTag(-1));
    next.addEventListener("click", () => gotoTag(1));
    nav.append(prev, mk("span", "", (panelTagList.indexOf(tagId) + 1) + " of " + panelTagList.length), next);
    head.appendChild(nav);
  }
  const btns = mk("div", "tpHeadBtns");
  const dockBtn = mk("button", "tpDockBtn", "");
  dockBtn.innerHTML =
    '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">' +
    '<rect x="2" y="3" width="18" height="16" rx="2" stroke="currentColor" stroke-width="2"/>' +
    '<rect x="12.5" y="7" width="4" height="8" rx="1" fill="currentColor"/></svg>';
  dockBtn.title = panelDocked ? "Undock" : "Dock";
  dockBtn.addEventListener("click", () => {
    panelDocked = !panelDocked;
    dockBtn.title = panelDocked ? "Undock" : "Dock";
    applyDock();
  });
  const x = mk("button", "", "✕");
  x.addEventListener("click", () => closeTagPanel(true));
  btns.append(dockBtn, x);
  head.appendChild(btns);
  applyDock();
  tagPanel.appendChild(head);

  const tabsBar = mk("div", "tpTabs");
  tagPanel.appendChild(tabsBar);
  const body = mk("div", "tpBody");
  tagPanel.appendChild(body);

  // ---- 画像 ----
    let gi = 0;
  function renderImages() {
    const caps = t.imageCaptions || [];
    const box = mk("div", "tpImgBox");
    const img = document.createElement("img");
    img.alt = "";
    const msg = mk("p", "tpMsg", "");
    img.onerror = () => { msg.textContent = "画像を読み込めません"; };
    img.onload = () => { msg.textContent = ""; };
    box.appendChild(img);
    body.appendChild(box);
    body.appendChild(msg);

    // 画像ごとの説明
    const cap = mk("div", "tpCap", "");
    body.appendChild(cap);

    const row = mk("div", "tpRow");
    const prev = mk("button", "", "前へ");
    const count = mk("span", "", "");
    const next = mk("button", "", "次へ");
    row.append(prev, count, next);
    if (images.length >= 2) body.appendChild(row);

    function update() {
      img.src = images[gi];
      count.textContent = (gi + 1) + " / " + images.length;
      cap.textContent = caps[gi] || "";
      cap.style.display = caps[gi] ? "" : "none";   // 説明がない画像では枠を出さない
    }
    prev.addEventListener("click", () => { gi = (gi - 1 + images.length) % images.length; update(); });
    next.addEventListener("click", () => { gi = (gi + 1) % images.length; update(); });
    update();
  }

  // ---- 説明文（長い文章）----
  function renderDetail() {
    body.appendChild(mk("div", "tpDetail", detail));
  }

  // ---- 動画（サンドボックスの外なのでYouTubeが再生できる）----
  function renderVideo() {
    const f = document.createElement("iframe");
    f.className = "tpVideo";
    f.title = "解説動画";
    f.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
    f.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    f.allowFullscreen = true;
    // modestbranding: YouTubeロゴを控えめに / rel=0: 終了後に他チャンネルの動画を出さない
    // iv_load_policy=3: 注釈を出さない / playsinline: その場で再生
    f.src = "https://www.youtube.com/embed/" + encodeURIComponent(vid) +
            "?rel=0&modestbranding=1&iv_load_policy=3&playsinline=1";
    body.appendChild(f);
  }

  // ---- クイズ（タブを行き来しても途中経過が残る）----
  const qs = { cq: 0, score: 0, answered: false, picked: -1, finished: false, sent: false, detailed: [], note: "", scroll: 0, text: "" };
  function renderQuiz() {
    const wrap = mk("div", "tpQuiz");
    wrap.style.flex = "1";
    body.appendChild(wrap);
    // スクロール位置を覚えておく（「回答する」で描き直しても位置を戻すため）
    wrap.addEventListener("scroll", () => { qs.scroll = wrap.scrollTop; });

    if (qs.finished) {
      wrap.appendChild(mk("p", "q", "クイズ終了！"));
      wrap.appendChild(mk("div", "res", quiz.length + "問中 " + qs.score + " 問正解！"));
      return;
    }

    const q = quiz[qs.cq];
    wrap.appendChild(mk("p", "q", q.question));

    const isText = q.type === "text";
    const corIdx = isText ? -1 : LETTERS.indexOf(q.answer);
    let textInput = null;
    if (isText) {
      textInput = document.createElement("input");
      textInput.type = "text";
      textInput.placeholder = "答えを入力してください";
      textInput.value = qs.text;
      textInput.disabled = qs.answered;
      textInput.style.cssText = "display:block; width:100%; box-sizing:border-box; padding:8px; margin:10px 0; font-size:14px;";
      textInput.addEventListener("input", () => { qs.text = textInput.value; qs.note = ""; });
      textInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && !qs.answered) check.click();
      });
      wrap.appendChild(textInput);
    }
    (isText ? [] : q.options).forEach((opt, i) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "tpQuizAnswer";
      input.checked = (qs.picked === i);
      input.disabled = qs.answered;
      input.addEventListener("change", () => { qs.picked = i; qs.note = ""; });
      label.appendChild(input);
      label.appendChild(document.createTextNode(" " + LETTERS[i] + ". " + opt));
      wrap.appendChild(label);
    });

    const check = mk("button", "", "回答する");
    check.style.display = qs.answered ? "none" : "inline-block";
    wrap.appendChild(check);

    const foot = mk("div", "foot");
    const res = mk("div", "res", qs.note);
    const nextBtn = mk("button", "", (qs.cq === quiz.length - 1) ? "結果を見る" : "次の問題へ");
    nextBtn.style.display = qs.answered ? "inline-block" : "none";
    foot.append(res, nextBtn);
    wrap.appendChild(foot);
    wrap.scrollTop = qs.scroll;   // 回答しても、見ていた位置のまま

    check.addEventListener("click", () => {
      if (qs.answered) return;
      let ok, selectedText, correctText;
      if (isText) {
        const typed = qs.text.trim();
        if (!typed) { res.textContent = "答えを入力してね！"; return; }
        const list = textAnswers(q);
        ok = list.some((a) => normalizeText(a) === normalizeText(typed));
        selectedText = typed;
        correctText = list[0];
      } else {
        if (qs.picked < 0) { res.textContent = "選択肢を選んでね！"; return; }
        ok = qs.picked === corIdx;
        selectedText = q.options[qs.picked];
        correctText = q.options[corIdx];
      }
      qs.answered = true;
      qs.detailed.push({
        questionText: q.question,
        selectedAnswer: selectedText,
        correctAnswer: correctText,
        isCorrect: ok
      });
      if (ok) qs.score++;
      qs.note = ok ? "正解！🎉" : (isText ? "不正解！ 正解例：" + correctText : "不正解！");
      showTab("quiz");
    });

    nextBtn.addEventListener("click", () => {
      if (qs.cq < quiz.length - 1) {
        qs.cq++; qs.answered = false; qs.picked = -1; qs.text = ""; qs.note = ""; qs.scroll = 0;   // 次の問題は一番上から
           } else {
        qs.finished = true;

        // 丸いタグマークをピンク色にする
        if (quiz.length > 0 && panelSdk) {
          panelSdk.Tag.editColor(tagId, {
            r: 1.0,
            g: 0.45,
            b: 0.68
          }).catch((e) => {
            console.error("タグの色変更エラー:", e);
          });
        }

        // 同じタグのタイトルパネルもピンク色にする
        markTitlePanelCompleted(tagId);

  if (!qs.sent && qs.detailed.length) {
    qs.sent = true;
    postResults((t.label || "") + "パネル", qs.detailed);
  }
}
      showTab("quiz");
    });
  }

  // ---- タブ（画像・動画・クイズの順。中身があるものだけ）----
    const tabs = [];
  if (detail)        tabs.push({ key: "detail", label: "説明文", render: renderDetail });
  if (images.length) tabs.push({ key: "images", label: "画像", render: renderImages });
  if (vid)           tabs.push({ key: "video",  label: "動画", render: renderVideo });
  if (quiz.length)   tabs.push({ key: "quiz",   label: "クイズ", render: renderQuiz });

  const buttons = {};
    function showTab(key) {
    body.innerHTML = "";               // 動画タブから離れると、動画も止まる
    tabs.forEach((tb) => buttons[tb.key].classList.toggle("active", tb.key === key));
    tabs.find((tb) => tb.key === key).render();
  }
  tabs.forEach((tb) => {
    const b = mk("button", "", tb.label);
    b.addEventListener("click", () => showTab(tb.key));
    buttons[tb.key] = b;
    tabsBar.appendChild(b);
  });

  if (tabs.length === 0) { body.appendChild(mk("p", "", "表示できる内容がありません")); }
  else showTab(tabs[0].key);

  tagPanel.style.display = "flex";
}

// ============================================================
//  タグの追加（工程ごと）
// ============================================================
// 処理が時間内に終わらないときに、原因が分かるエラーにする
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(label + " が " + (ms / 1000) + "秒以内に終わりませんでした")), ms)
    )
  ]);
}

// Sweepの一覧が届くまで待つ（床の高さを推定するのに必要）
async function waitForSweeps(ms) {
  const start = Date.now();
  while (!tagSweeps.length && Date.now() - start < ms) {
    await waitMs(100);
  }
}

// タグの位置から、棒の根元（床）と棒の長さを決める
// ・シートの y ＝ 丸い印の高さ
// ・床 ＝ タグに一番近いSweepの高さ − SWEEP_CAMERA_HEIGHT
function tagGeometry(t) {
  let groundY = null;

  if (tagSweeps.length) {
    let best = null;
    let bestD = Infinity;
    tagSweeps.forEach((s) => {
      const dx = s.position.x - t.x;
      const dy = s.position.y - t.y;
      const dz = s.position.z - t.z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestD) { bestD = d; best = s; }
    });
    if (best) groundY = best.position.y - SWEEP_CAMERA_HEIGHT;
  }

  // Sweepが取れなかったときは、固定の長さにする
  if (groundY === null) groundY = t.y - TAG_STEM_HEIGHT;

  const len = Math.max(t.y - groundY, MIN_STEM);

  return {
    anchor: { x: t.x, y: t.y - len, z: t.z },   // 棒の根元（床）
    stem: { x: 0, y: len, z: 0 }                // 根元から丸い印までの棒
  };
}

// 標準の吹き出しを無効にする設定を、裏で行う（待たない）
function allowActionLater(sdk, tagId, label) {
  (async () => {
    for (let k = 0; k < 8; k++) {
      try {
        await sdk.Tag.allowAction(tagId, { navigating: false, opening: false, docking: false, sharing: false });
        console.log("[タグ] 設定完了:", label);
        return;
      } catch (e) {
        await waitMs(300);
      }
    }
    console.warn("[タグ] 動作設定(allowAction)に失敗しました（タグは追加済み）:", label);
  })();
}

async function setupTags(sdk, period, token) {
  const failed = [];
  const tagMap = {};          // タグID → 設定
  const tagList = [];         // タグIDの並び順
  panelSdk = sdk;
  closeTagPanel(false);

  // 全Sweep（移動できる地点）の位置を取得しておく（タグに近い地点を探すため）
  tagSweeps = [];
  try {
    sdk.Sweep.data.subscribe({
      onCollectionUpdated(c) { tagSweeps = collectSweeps(c); }
    });
    } catch (e) {
    console.error("Sweepの一覧を取得できませんでした:", e);
  }
  await waitForSweeps(5000);   // 床の高さの推定に使う

    // 全タグを同時に追加する（1つずつ待たない）
  const results = await Promise.all((period.tags || []).map(async (t) => {
    if (token !== loadToken) return null;
    try {
      const geom = tagGeometry(t);
      t._geom = geom;
      console.log("[タグ] 追加開始:", t.label,
        { 印の高さ: t.y, 根元: geom.anchor.y, 棒の長さ: geom.stem.y });
      const [tagId] = await withTimeout(
        sdk.Tag.add({
          label: t.label,
          description: "",   // 説明文は自作パネルの下部に表示する
          anchorPosition: geom.anchor,
          stemVector: geom.stem
        }),
        10000,
        "タグ追加(Tag.add)"
      );
      console.log("[タグ] 追加完了:", t.label, tagId);
      addTitlePanel(tagId, t, period);
      updateSigns();                            // タイトルパネルをすぐ表示する
      allowActionLater(sdk, tagId, t.label);    // 標準の吹き出しの無効化は裏で行う
      return { tagId, t };
    } catch (e) {
      console.error("タグの追加エラー:", t.label, e);
      failed.push(t.label || "(名前なし)");
      return null;
    }
  }));

  // 並び順（シートの順）どおりにタグIDを登録する
  results.forEach((r) => {
    if (r) {
      tagMap[r.tagId] = r.t;
      tagList.push(r.tagId);
    }
  });

  panelTagList = tagList;
  panelTagMap = tagMap;
  panelPeriod = period;

  // タグをクリックしたらパネルを開く（閉じるのは「✕」、または別のタグをクリックしたとき）
  const onTag = (id) => {
    if (token !== loadToken || !tagMap[id]) return;
    if (panelTagId !== id) openTagById(id, tagMap[id], period);
  };
  sdk.on(sdk.Mattertag.Event.CLICK, onTag);

  // 念のため：標準の「選択」でも開けるようにしておく（開くだけで、閉じはしない）
  sdk.Tag.openTags.subscribe({
    onChanged(state) {
      const sel = state && state.selected ? Array.from(state.selected) : [];
      if (sel.length) onTag(sel[0]);
    }
  });

  return failed;
}

// ============================================================
//  タグのタイトルパネル（丸い印の上に、いつも表示される）
//  ・全タグに、タグ名のパネルが自動で付く（設定は不要）
//  ・パネルをクリックすると、そのタグの場所へ移動して詳細パネルが開く
//  ・config.js で画像に変えることもできる（下のSIGNS／titleImage）
//  3D上の位置を画面上の位置に変換して重ねるため、常に正面を向く。
// ============================================================
const SHOW_TAG_TITLES = true;   // false にすると、タイトルパネルを出さない
const TAG_STEM_HEIGHT = 0.8;   // シートに h がないタグの棒の長さ(m)。以前は 0.3
const SWEEP_CAMERA_HEIGHT = 1.5;  // Sweep（撮影地点）の床からの高さ(m)。棒が床に着かないときはここを調整
const MIN_STEM = 0.1;             // 棒の最小の長さ(m)
const TITLE_RISE = 0.15;        // 丸い印から、パネルの下端までの高さ(m)       // 丸い印から、パネルの下端までの高さ(m)
const SIGN_REF_DIST = 3;        // この距離(m)のとき、画像が設定した幅になる／文字のパネルが等倍になる
const SIGN_MAX_DIST = 1000;     // これより遠いと表示しない(m)。十分大きい値にして、全タグを表示する
const SIGN_MIN_PX = 40;         // 画像の最小の幅(px)
const SIGN_MAX_PX = 480;        // 画像の最大の幅(px)
const SIGN_BEHIND_CHECK = true; // 背後のものを隠す。まったく出ないときは false にして試す
const SIGN_DEBUG = false;       // true にすると、Consoleに座標を出す（原因調べ用）

(function injectSignStyle() {
  const st = document.createElement("style");
  st.textContent = `
    /* タイトルパネル：通常時は青緑色 */
  .tagTitle {
    position:absolute;
    left:0;
    top:0;
    display:none;
    transform-origin:50% 100%;
    box-sizing:border-box;
    background:#fff;
    color:#20b8ca;
    border:4px solid #20b8ca;
    font:bold 22px sans-serif;
    padding:14px 26px;
    border-radius:0;
    box-shadow:0 2px 6px rgba(0,0,0,.2);
    white-space:nowrap;
    pointer-events:auto;
    cursor:pointer;
    user-select:none;
  }

  /* タイトルパネルの下向きの三角形 */
  .tagTitle::after {
    content:"";
    position:absolute;
    left:50%;
    bottom:-10px;
    margin-left:-8px;
    border:8px solid transparent;
    border-top-color:currentColor;
    border-bottom:0;
  }

  /* クイズ完了後：ピンク色 */
  .tagTitle.completed {
    color:#f48aa8;
    border-color:#f48aa8;
  }

  .tagTitle.img { padding:0; background:none; box-shadow:none; border-radius:0; }
  .tagTitle.img::after { display:none; }
  .tagTitle.img img { display:block; width:100%; }
    
     /* タグの見方を説明する案内板（複数枚・＜＞で切り替え） */
  .guideBoard {
    position:absolute;
    display:none;
    width:380px;
    pointer-events:none;      /* 板そのものは3D操作の邪魔をしない */
  }
  .guideBoard img { display:block; width:100%; height:auto; object-fit:contain; }
  .guideBoard .gbBtn {
    position:absolute; top:50%;
    width:20px; height:34px; padding:0;
    border:none; border-radius:6px;
    background:rgba(110,110,110,.45);        /* 灰色の背景（最後の数字が小さいほど薄い） */
    color:#fff; font:20px/34px sans-serif; text-align:center;
    transform:translateY(-50%) scaleY(1.2);  /* 縦長にする */
    cursor:pointer; pointer-events:auto;     /* ボタンだけクリックできる */
  }
  .guideBoard .gbBtn:hover { background:rgba(70,70,70,.65); }
  .guideBoard .gbArrow { position:relative; }
  .guideBoard .gbPrev .gbArrow { left:-5px; }   /* 〈 を左（外側）へ。数字を大きくするともっと動く */
  .guideBoard .gbNext .gbArrow { left:5px; }    /* 〉 を右（外側）へ */
  .guideBoard .gbPrev { left:7px; }
  .guideBoard .gbNext { right:7px; }
  .guideBoard .gbCount {
    position:absolute; top:6px; left:6px;    /* 左上に表示 */
    display:none;                            /* 切り替えたときだけ表示する */
    padding:3px 10px; border-radius:6px;
    background:rgba(110,110,110,.45);        /* 〈〉と同じ背景 */
    color:#fff; font:bold 14px sans-serif;
  }
    `;
  document.head.appendChild(st);
})();

const signLayer = document.createElement("div");
signLayer.style.cssText = "position:absolute; left:0; top:0; overflow:hidden; pointer-events:none; z-index:900;";
$("matterportContainer").appendChild(signLayer);

// ============================================================
// Matterport画面の左上に工程名を表示
// ============================================================

const periodTitle = document.createElement("div");

periodTitle.id = "periodTitle";

periodTitle.style.cssText = `
  position: absolute;
  top: 50px;
  left: 20px;
  z-index: 950;
  color: #fff;
  font-size: 20px;
  font-weight: normal;
  font-family: Georgia, "Yu Mincho", "游明朝", serif;
  text-shadow: 1px 2px 4px rgba(0,0,0,0.8);
  pointer-events: none;
`;

$("matterportContainer").appendChild(periodTitle);

let signItems = [];
let signPose = null;
let signSdk = null;
let signDebugDone = false;

function clearSigns() {
  signLayer.innerHTML = "";
  signItems = [];
  signPose = null;
  signSdk = null;
  signDebugDone = false;
}

function updateSigns() {
  const frame = $("showcase-iframe");
  if (!signSdk || !signPose || !frame || !frame.clientWidth) return;
  const size = { w: frame.clientWidth, h: frame.clientHeight };
  signLayer.style.width = size.w + "px";      // Dock中は3D画面の幅に合わせる
  signLayer.style.height = size.h + "px";

  // ドールハウス・間取り図の表示では出さない
  const hideMode = /dollhouse|floorplan/.test(String(signPose.mode));

  for (const it of signItems) {
    if (it.el.dataset.broken) continue;      // 画像を読み込めなかったものは出さない
    let show = !hideMode;
    let c = null;
    let dist = 0;
    if (show) {
      c = signSdk.Conversion.worldToScreen(it.pos, signPose, size);
      const dx = it.pos.x - signPose.position.x;
      const dy = it.pos.y - signPose.position.y;
      const dz = it.pos.z - signPose.position.z;
      dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (SIGN_DEBUG && !signDebugDone) {
        console.log("[タイトルパネル] 座標:", c, "距離:", dist.toFixed(2), "モード:", signPose.mode);
      }
      if (dist > SIGN_MAX_DIST || dist < 0.2) show = false;
      if (SIGN_BEHIND_CHECK && c.z > 1) show = false;               // カメラの背後
      if (c.x < -SIGN_MAX_PX || c.x > size.w + SIGN_MAX_PX ||
          c.y < -SIGN_MAX_PX || c.y > size.h + SIGN_MAX_PX) show = false;   // 画面の外
    }
    if (!show) { it.el.style.display = "none"; continue; }

    let scale = 1;
    if (it.kind === "image") {
      it.el.style.width = Math.max(SIGN_MIN_PX, Math.min(SIGN_MAX_PX, it.width * SIGN_REF_DIST / dist)) + "px";
    } else {
      scale = Math.max(0.45, Math.min(1.2, SIGN_REF_DIST / dist));     // 遠いと少し小さく
    }
        const anchorY = it.el.dataset.anchor === "center" ? "-50%" : "-100%";   // 案内板は中心、タイトルは下端を基準にする
    it.el.style.transform =
      "translate(" + c.x.toFixed(1) + "px," + c.y.toFixed(1) + "px) translate(-50%," + anchorY + ") scale(" + scale.toFixed(3) + ")";
    // 近いものほど手前に表示する（遠いタイトルが近いタイトルの上に来ないようにする）
    it.el.style.zIndex = String(Math.max(1, Math.round(100000 - dist * 100)));
    it.el.style.display = "block";
  }
  if (SIGN_DEBUG) signDebugDone = true;
}

// 位置・見た目が決まったパネルを1つ追加する
function pushSign(el, pos, kind, width, onClick, tagId) {
  if (onClick) el.addEventListener("click", onClick);
  signLayer.appendChild(el);
  signItems.push({
    el: el,
    pos: pos,
    kind: kind,
    width: width || 200,
    tagId: tagId || null
  });
}

// クイズを完了したタグのタイトルパネルをピンク色にする
function markTitlePanelCompleted(tagId) {
  const item = signItems.find((it) => it.tagId === tagId);

  if (item) {
    item.el.classList.add("completed");
  }
}

function makeImageSign(src, extraClass) {
  const box = document.createElement("div");
  box.className = "tagTitle img " + (extraClass || "");
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  img.onerror = () => { console.warn("パネルの画像を読み込めません:", src); box.style.display = "none"; box.dataset.broken = "1"; };
  img.src = src;
  box.appendChild(img);
  return box;
}

// タグの見方を説明する案内板を作成（画像は config.js の GUIDE_IMAGES で複数指定できる）
const GUIDE_IMAGES = (Array.isArray(CONFIG_ALL.GUIDE_IMAGES) && CONFIG_ALL.GUIDE_IMAGES.length)
  ? CONFIG_ALL.GUIDE_IMAGES
  : ["./guide-board.png"];

function makeGuideBoard() {
  const board = document.createElement("div");
  board.className = "guideBoard";

  const img = document.createElement("img");
  img.alt = "VTのタグについての案内";
  img.draggable = false;
  img.onerror = () => console.warn("案内板の画像を読み込めません:", img.src);
  board.appendChild(img);

  let gi = 0;
  const count = document.createElement("div");
  count.className = "gbCount";

  // 「1 / 2」は、切り替えたときに5秒だけ表示する（5秒以内にまた切り替えたら、5秒数え直し）
  const COUNT_SHOW_MS = 5000;
  let countTimer = null;

  function showCount() {
    count.textContent = (gi + 1) + " / " + GUIDE_IMAGES.length;
    count.style.display = "block";
    clearTimeout(countTimer);
    countTimer = setTimeout(() => { count.style.display = "none"; }, COUNT_SHOW_MS);
  }

  function update(withCount) {
    img.src = GUIDE_IMAGES[gi];
    if (withCount) showCount();
  }

  if (GUIDE_IMAGES.length >= 2) {
    const prev = document.createElement("button");
    prev.className = "gbBtn gbPrev";
    prev.type = "button";
    const prevArrow = document.createElement("span");
    prevArrow.className = "gbArrow";
    prevArrow.textContent = "〈";
    prev.appendChild(prevArrow);
    prev.addEventListener("click", (e) => {
      e.stopPropagation();
      gi = (gi - 1 + GUIDE_IMAGES.length) % GUIDE_IMAGES.length;
      update(true);
    });

    const next = document.createElement("button");
    next.className = "gbBtn gbNext";
    next.type = "button";
    const nextArrow = document.createElement("span");
    nextArrow.className = "gbArrow";
    nextArrow.textContent = "〉";
    next.appendChild(nextArrow);
    next.addEventListener("click", (e) => {
      e.stopPropagation();
      gi = (gi + 1) % GUIDE_IMAGES.length;
      update(true);
    });

    board.appendChild(prev);
    board.appendChild(next);
    board.appendChild(count);
  }

  update();
  return board;
}

// タグを追加できたら、その丸い印の上にタイトルパネルを付ける
function addTitlePanel(tagId, t, period) {
  if (!SHOW_TAG_TITLES || !signSdk) return;

    // 丸い印はシートの y の高さにあるので、その少し上にパネルを置く
  const pos = {
    x: t.x,
    y: t.y + TITLE_RISE,
    z: t.z
  };

  const open = () => openTagById(tagId, t, period);

  if (t.titleImage) {
    pushSign(makeImageSign(t.titleImage), pos, "image", t.titleImageWidth || 160, open);
  } else {
    // タグの並び順から番号を取得
    const tagIndex = (period.tags || []).indexOf(t);

    // 丸数字（1〜20）
    const circledNumbers = [
      "①", "②", "③", "④", "⑤",
      "⑥", "⑦", "⑧", "⑨", "⑩",
      "⑪", "⑫", "⑬", "⑭", "⑮",
      "⑯", "⑰", "⑱", "⑲", "⑳"
    ];

    const number = tagIndex >= 0
      ? (circledNumbers[tagIndex] || (tagIndex + 1) + ".")
      : "";

    const el = document.createElement("div");
    el.className = "tagTitle";
    el.textContent = number + " " + (t.label || "");

    pushSign(el, pos, "text", 0, open, tagId);
  }
}

const GUIDE_DISTANCE = 3.0;   // 案内板を置く、カメラからの距離(m)
const GUIDE_TILT_PX = 110;    // 最初の視点を上向きにする量(px)。大きいほど上を向く。0なら回さない
const GUIDE_Y_OFFSET = 0.3;   // 板を、視点の中央より上げる量(m)。大きいほど上に出る

// カメラの正面、dist(m) 先の点を求める。
// 角度の符号を決め打ちせず、実際に画面の中央に映る向きを選ぶ
function guideWorldPoint(sdk, pose, dist) {
  const frame = $("showcase-iframe");
  const size = { w: frame.clientWidth, h: frame.clientHeight };
  const yaw = pose.rotation.y * Math.PI / 180;     // 左右
  const pitch = pose.rotation.x * Math.PI / 180;   // 上下

  let best = null;
  let bestScore = Infinity;
  for (const sx of [1, -1]) for (const sz of [1, -1]) for (const sp of [1, -1]) {
    const fwd = {
      x: sx * Math.sin(yaw) * Math.cos(pitch),
      y: sp * Math.sin(pitch),
      z: sz * Math.cos(yaw) * Math.cos(pitch)
    };
    const p = {
      x: pose.position.x + fwd.x * dist,
      y: pose.position.y + fwd.y * dist,
      z: pose.position.z + fwd.z * dist
    };
    let c;
    try {
      c = sdk.Conversion.worldToScreen(p, pose, size);
    } catch (e) {
      continue;
    }
    if (c.z > 1) continue;   // カメラの背後
    const score = Math.hypot(c.x - size.w / 2, c.y - size.h / 2);
    if (score < bestScore) { bestScore = score; best = p; }
  }
  return best;
}

// カメラが止まるのを待ってから、正面に案内板を置く
// カメラの動きが止まる（0.5秒動かない）のを待つ
async function waitCameraStable(sdk, maxMs) {
  const start = Date.now();
  let lastKey = "";
  let stableSince = Date.now();

  while (Date.now() - start < maxMs) {
    await waitMs(150);
    if (signSdk !== sdk) return false;   // 工程が切り替わった
    const p = signPose;
    if (!p || !p.position || !p.rotation || /dollhouse|floorplan/i.test(String(p.mode))) {
      lastKey = "";
      continue;
    }
    const key = [p.position.x, p.position.y, p.position.z, p.rotation.x, p.rotation.y]
      .map((n) => n.toFixed(2)).join(",");
    if (key !== lastKey) {
      lastKey = key;
      stableSince = Date.now();
    } else if (Date.now() - stableSince > 500) {
      return true;   // 0.5秒動いていない
    }
  }
  return false;
}

// カメラが止まったら、視点を少し上向きにして、そのやや上に案内板を置く
async function placeGuideWhenStable(sdk) {
  await waitCameraStable(sdk, 8000);
  if (signSdk !== sdk) return;

  // 最初の視点を少し上向きにする（タグが画面の下に下がり、板と重なりにくくなる）
  if (GUIDE_TILT_PX !== 0) {
    const frame = $("showcase-iframe");
    try {
      await sdk.Camera.lookAtScreenCoords(
        frame.clientWidth / 2,
        frame.clientHeight / 2 - GUIDE_TILT_PX
      );
    } catch (e) {
      console.warn("視点を上向きにできませんでした:", e);
    }
    await waitMs(300);                       // 回り始めるのを待つ
    await waitCameraStable(sdk, 4000);       // 回り終わるのを待つ
    if (signSdk !== sdk) return;
  }

  const pose = signPose;
  if (!pose || !pose.position || !pose.rotation) return;

  const point = guideWorldPoint(sdk, pose, GUIDE_DISTANCE);
  if (!point) {
    console.warn("案内板の位置を決められませんでした");
    return;
  }
  point.y += GUIDE_Y_OFFSET;   // 中央より少し上に置く

  const board = makeGuideBoard();
  board.dataset.anchor = "center";   // 板の中心を、その点に合わせる
  pushSign(board, point, "image", 380, null);
  updateSigns();
  console.log("タグ説明用の案内板を設置しました:", point);
}

// 位置を指定した案内画像と、タグの見方を説明する案内板
function setupSigns(sdk, period) {
  clearSigns();
  signSdk = sdk;

  // 既存のconfig.jsに設定された案内画像はそのまま表示する
  const list = (SIGNS[buildingId] && SIGNS[buildingId][period.id]) || [];

  list.forEach((sg, i) => {
    let pos = null;

    if (sg.tag) {
      const t = (period.tags || []).find((x) => x.label === sg.tag);

      if (!t) {
        console.warn("案内パネル: タグ「" + sg.tag + "」が見つかりません");
        return;
      }

      pos = {
        x: t.x,
        y: t.y + (typeof sg.offsetY === "number" ? sg.offsetY : 0.8),
        z: t.z
      };

    } else if (["x", "y", "z"].every((k) => typeof sg[k] === "number")) {
      pos = { x: sg.x, y: sg.y, z: sg.z };

    } else {
      console.warn("案内パネル " + (i + 1) + "番目: tag か x,y,z のどちらかを書いてください");
      return;
    }

    if (!sg.image) {
      console.warn("案内パネル " + (i + 1) + "番目: image がありません");
      return;
    }

    pushSign(makeImageSign(sg.image), pos, "image", sg.width || 200, null);
  });

  sdk.Camera.pose.subscribe((pose) => {
    signPose = pose;
    updateSigns();
  });

  // カメラが止まったら、正面に案内板を置く
  placeGuideWhenStable(sdk);
}

// ============================================================
//  編集モード（?edit=1）：座標とSweep IDを画面に表示
// ============================================================
let editFrozen = false;
let lastStandText = "";
let lastPosText = "";
let lastSweepId = "";

function setupEditMode(sdk, iframe) {
  if (!EDIT_MODE) return;
  $("editInfo").style.display = "block";
  editFrozen = false;

  // マウスがモデルの外（このパネル上）に出たら値を固定する
  iframe.addEventListener("mouseenter", () => { editFrozen = false; });
  iframe.addEventListener("mouseleave", () => { editFrozen = true; });

  sdk.Pointer.intersection.subscribe((d) => {
    if (editFrozen || !d || !d.position) return;
    const f = (n) => Math.round(n * 10000) / 10000;
    lastPosText = "x: " + f(d.position.x) + ", y: " + f(d.position.y) + ", z: " + f(d.position.z) + ",";
    $("editPos").textContent = "座標: " + lastPosText;
  });

    sdk.Sweep.current.subscribe((s) => {
    if (s && s.sid) {
      lastSweepId = s.sid;
      let posNote = "";
      if (s.position) {
        const f = (n) => Math.round(n * 10000) / 10000;
        lastStandText = f(s.position.x) + "\t" + f(s.position.y) + "\t" + f(s.position.z);
        posNote = "  (x: " + f(s.position.x) + ", y: " + f(s.position.y) + ", z: " + f(s.position.z) + ")";
      }
      $("editSweep").textContent = "Sweep ID: " + lastSweepId + posNote;
    }
  });
}

function copyText(text) {
  if (text && navigator.clipboard) navigator.clipboard.writeText(text);
}
$("copyPos").addEventListener("click", () => copyText(lastPosText));
$("copySweep").addEventListener("click", () => copyText(lastSweepId));
$("copyStand").addEventListener("click", () => copyText(lastStandText));

// ============================================================
//  工程の切り替え
// ============================================================
function resetUiForPeriod(period) {
  stopQuizTimer();
  hideQuizIntro();
  reopenBtn().style.display = "none";
  $("quiz").style.display = "none";
  $("resultScreen").style.display = "none";
  closeTagPanel(false);
  clearSigns();

  questions = period.quiz || [];
  currentQuestion = 0;
  correctCount = 0;
  answerResults = [];
  detailedAnswers = [];

  // 内容がないメニューは隠す
  $("testButton").style.display = questions.length ? "block" : "none";
  // スプレッドシートで「不可能」になっている期は、クイズボタンを灰色にして押せなくする
  const quizOk = period.quizEnabled !== false;
  $("testButton").disabled = !quizOk;
  $("testButton").title = quizOk ? "" : "この工程では、まだ確認テストに回答できません";

  lastPosText = "";
  lastSweepId = "";
  lastStandText = "";
  $("editPos").textContent = "座標: （モデル上にマウスを置く）";
  $("editSweep").textContent = "Sweep ID: -";

  document.querySelectorAll("#periodList button").forEach((b) => {
    b.classList.toggle("active", b.dataset.id === period.id);
  });
}

async function switchPeriod(periodId) {
  const period = building.periods.find((p) => p.id === periodId);
  if (!period) return;

  const token = ++loadToken;

  // 切り替え前に、途中のメインクイズの回答を送る
  sendMainResults();

  currentPeriod = period;
  resetUiForPeriod(period);
  showOverlay((period.name || period.id) + " を読み込み中…", false);
  periodTitle.textContent = period.name || period.id;

  try {
    // iframe を作り直して、新しいモデルに接続する
    const old = $("showcase-iframe");
    const fresh = document.createElement("iframe");
    fresh.id = "showcase-iframe";
    fresh.allow = "fullscreen; xr-spatial-tracking";
    const modelUrl = new URL(period.modelUrl);
modelUrl.searchParams.set("title", "0");
modelUrl.searchParams.set("play", "1");   // 開始画面の再生ボタンを押さなくても始める

fresh.src = modelUrl.toString();
    old.replaceWith(fresh);
    mpSdk = null;

    const sdk = await connect(fresh);
    if (token !== loadToken) return;      // その間に別の工程が選ばれた
        mpSdk = sdk;
    window.mpSdk = sdk;                    // コンソールでの確認用

    // モデルの表示が始まるまで待つ（早すぎるとタグ追加が返ってこないことがある）
        console.log("[読み込み] モデルの準備を待っています");
    // 待っている間は、黒い表示をクリックが通り抜けるようにする（再生ボタンを押せるように）
    $("loading").style.pointerEvents = "none";
    $("loading").textContent = (period.name || period.id) + " を読み込み中…";
    try {
      await withTimeout(
        sdk.App.state.waitUntil((s) => s.phase === sdk.App.Phase.PLAYING),
        60000,
        "モデルの準備"
      );
    } finally {
      $("loading").style.pointerEvents = "";
    }
      console.log("[読み込み] モデルの準備ができました");
    hideOverlay();   // モデルが見えたら、すぐ操作できるようにする（タグは続けて表示される）

    setupEditMode(sdk, fresh);
    setupSigns(sdk, period);
    const failed = await setupTags(sdk, period, token);
    if (token !== loadToken) return;

    if (failed.length) {
      showOverlay("追加できなかったタグ: " + failed.join("、") + "（詳細はコンソール）", true);
    } else {
      hideOverlay();
    }
  } catch (e) {
    console.error("モデルの読み込みエラー:", e);
    if (token === loadToken) {
      showOverlay("モデルを読み込めませんでした。config.js の modelUrl を確認してください。", true);
    }
  }
}

function buildPeriodList() {
  const list = $("periodList");
  list.innerHTML = "";
  building.periods.forEach((p) => {
    const b = document.createElement("button");
    b.textContent = p.name || p.id;
    b.dataset.id = p.id;
    b.addEventListener("click", () => {
      // メニューを閉じる
  list.classList.remove("open");
      closeMainMenu();
      if (currentPeriod && currentPeriod.id === p.id) return;
      switchPeriod(p.id);
    });
    list.appendChild(b);
  });
}

// 「工程の切り替え」を押すと、第1期・第2期…の一覧を開閉する
$("periodMenuButton").addEventListener("click", () => {
  $("periodList").classList.toggle("open");
});

// ============================================================
//  起動
// ============================================================
function init() {
  if (!building) {
    $("studentGateError").textContent =
      "建物ID「" + buildingId + "」が config.js にありません。使える建物: " +
      Object.keys(BUILDINGS).join("、") + (configNotice ? "\n" + configNotice : "");
    $("startMatterport").disabled = true;
    return;
  }

  document.title = building.name;
  $("buildingTitle").textContent = building.name;

  const warnings = validateBuilding(building);
  if (configNotice) warnings.unshift(configNotice);
  warnings.forEach((w) => {
    const li = document.createElement("li");
    li.textContent = w;
    $("configWarnings").appendChild(li);
    console.warn("設定の注意:", w);
  });

  // 名簿での本人確認（gasUrl が設定されていれば行う。config.js の SETTINGS.requireLogin: false で無効にできる）
  const LOGIN_REQUIRED =
    /^https?:\/\//.test(SETTINGS.gasUrl || "") && SETTINGS.requireLogin !== false;

      // スプレッドシートの読み込みが完了したので、
  // フォームの送信を許可する
  $("studentGateForm").removeAttribute("onsubmit");

  // 利用開始ボタンを有効にする
  $("startMatterport").disabled = false;

  // 読み込み中の表示を消す
  $("studentGateLoading").style.display = "none";

  $("studentGateForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const studentName = $("studentName").value.trim();
    const studentId = $("studentId").value.trim();
    if (!studentName || !studentId) {
      $("studentGateError").textContent = "氏名と学籍番号を入力してください。";
      return;
    }

    let info = { studentName, studentId };

    if (LOGIN_REQUIRED) {
      const btn = $("startMatterport");
      btn.disabled = true;
      $("studentGateError").textContent = "確認中…";
      try {
        const url = SETTINGS.gasUrl +
          "?action=login" +
          "&studentId=" + encodeURIComponent(studentId) +
          "&studentName=" + encodeURIComponent(studentName) +
          "&t=" + Date.now();
        const res = await fetch(url);
        const json = await res.json();
        if (!json.ok) {
          $("studentGateError").textContent =
            json.error || "学籍番号と氏名の組み合わせが、名簿にありません。";
          btn.disabled = false;
          return;
        }
        // 名簿に登録されている表記を記録に使う
        info = { studentName: json.studentName, studentId: json.studentId };
      } catch (e) {
        console.error("本人確認エラー:", e);
        $("studentGateError").textContent =
          "確認できませんでした。通信状況を確認して、もう一度お試しください。";
        btn.disabled = false;
        return;
      }
      btn.disabled = false;
    }

    studentInfo = info;
    $("studentGateError").textContent = "";
    $("studentGate").style.display = "none";

    buildPeriodList();
    const wanted = params.get("period");
    const first = building.periods.find((p) => p.id === wanted) || building.periods[0];
    switchPeriod(first.id);
  });
}

init();