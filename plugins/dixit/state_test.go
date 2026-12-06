package dixit

import (
	"strings"
	"testing"
)

func TestStartAndView(t *testing.T) {
	p := New(Config{Dir: t.TempDir()})
	players := []DPlayer{
		{ID: "u1", Nickname: "A"},
		{ID: "u2", Nickname: "B"},
		{ID: "u3", Nickname: "C"},
	}
	st, err := p.StartGame("cv1", "u1", players)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	if st.Phase != phaseStory {
		t.Fatalf("phase = %s", st.Phase)
	}
	if len(st.Players[0].Hand) != HandSize {
		t.Fatalf("hand = %d", len(st.Players[0].Hand))
	}
	if st.StoryIdx != 0 {
		t.Fatalf("storyidx = %d", st.StoryIdx)
	}
	v, err := p.View("cv1", "u1")
	if err != nil {
		t.Fatalf("view: %v", err)
	}
	me := v["game"].(map[string]any)["me"].(map[string]any)
	if me["idx"] != 0 {
		t.Fatalf("view me.idx = %v", me["idx"])
	}
	// 讲者出牌 → 状态应持久化为 pick
	card := me["hand"].([]int)[0]
	if _, err := p.StoryPlay("cv1", "u1", card); err != nil {
		t.Fatalf("story play: %v", err)
	}
	st2, err2 := p.loadState("cv1")
	if err2 != nil {
		t.Fatalf("reload: %v", err2)
	}
	if st2.Phase != phasePick {
		t.Fatalf("phase after story = %s, want pick", st2.Phase)
	}
	if len(st2.Table) != 1 {
		t.Fatalf("table = %d", len(st2.Table))
	}
}

func dixitPlayers(n int) []DPlayer {
	out := make([]DPlayer, n)
	for i := range out {
		out[i] = DPlayer{ID: "u" + itoa(i+1), Nickname: "玩家" + itoa(i+1)}
	}
	return out
}

// 人数有上下限：2 个人猜不了，超过 6 个人一副牌不够发（原来直接越界 panic）；开局的人得在名单里
func TestStartPlayerCountLimits(t *testing.T) {
	p := New(Config{Dir: t.TempDir()})
	if _, err := p.StartGame("cv1", "u1", dixitPlayers(MinPlayers-1)); err == nil {
		t.Fatal("2 个人也开成了局")
	}
	if _, err := p.StartGame("cv1", "u1", dixitPlayers(MaxPlayers+1)); err == nil || !strings.Contains(err.Error(), "需要 3–6 名玩家") {
		t.Fatalf("7 个人开局 err = %v，应为人数不合规（原来会 panic）", err)
	}
	if _, err := p.View("cv1", "u1"); err != errGameNotFound {
		t.Fatalf("被拒的开局留下了对局: %v", err)
	}
	if _, err := p.StartGame("cv1", "nobody", dixitPlayers(MinPlayers)); err != errNotPlayer {
		t.Fatalf("不在名单里的人开局 err = %v, want errNotPlayer", err)
	}
	// 刚好 6 个人：60 张全部发完
	st, err := p.StartGame("cv1", "u1", dixitPlayers(MaxPlayers))
	if err != nil {
		t.Fatalf("6 人开局: %v", err)
	}
	if len(st.Deck) != 0 || len(st.Players) != MaxPlayers {
		t.Fatalf("6 人开局后 deck=%d players=%d", len(st.Deck), len(st.Players))
	}
	for i := range st.Players {
		if len(st.Players[i].Hand) != HandSize {
			t.Fatalf("玩家 %d 的手牌 = %d", i, len(st.Players[i].Hand))
		}
	}
}

func dixitGame(t *testing.T) (*Plugin, *DixitState) {
	t.Helper()
	p := New(Config{Dir: t.TempDir()})
	if _, err := p.StartGame("cv1", "u1", dixitPlayers(3)); err != nil {
		t.Fatalf("start: %v", err)
	}
	return p, dixitLoad(t, p)
}

func dixitLoad(t *testing.T, p *Plugin) *DixitState {
	t.Helper()
	st, err := p.loadState("cv1")
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	return st
}

func dixitView(t *testing.T, p *Plugin, who string) map[string]any {
	t.Helper()
	v, err := p.View("cv1", who)
	if err != nil {
		t.Fatalf("view %s: %v", who, err)
	}
	return v["game"].(map[string]any)
}

// dixitTable 读视图里桌面上的牌
func dixitTable(t *testing.T, g map[string]any) []map[string]any {
	t.Helper()
	raw, ok := g["table"].([]map[string]any)
	if !ok {
		t.Fatalf("table = %#v", g["table"])
	}
	return raw
}

// 出牌阶段桌上的牌不下发牌面（讲者的牌是第一张上桌的，看到牌面就不用猜了）；
// 投票开始才亮牌，并且只给查看者标出他自己出的那一张；结算后标出每张是谁的
func TestTableViewHidesCardsWhilePicking(t *testing.T) {
	p, st := dixitGame(t)
	storyCard := st.Players[0].Hand[3]
	if _, err := p.StoryPlay("cv1", "u1", storyCard); err != nil {
		t.Fatalf("story play: %v", err)
	}
	if _, err := p.SetClue("cv1", "u1", "一轮明月"); err != nil {
		t.Fatalf("clue: %v", err)
	}
	u2Card := dixitLoad(t, p).Players[1].Hand[0]
	if _, err := p.Pick("cv1", "u2", u2Card); err != nil {
		t.Fatalf("pick u2: %v", err)
	}

	for _, viewer := range []string{"u1", "u2", "u3", "stranger"} {
		g := dixitView(t, p, viewer)
		if g["phase"] != phasePick || g["clue"] != "一轮明月" || g["pick_progress"] != "2/3" {
			t.Fatalf("%s: phase=%v clue=%v pick_progress=%v", viewer, g["phase"], g["clue"], g["pick_progress"])
		}
		table := dixitTable(t, g)
		if len(table) != 2 {
			t.Fatalf("%s: table = %d 张, want 2", viewer, len(table))
		}
		for _, entry := range table {
			if entry["card"] != 0 || entry["player_idx"] != -1 {
				t.Fatalf("出牌阶段 %s 看到了桌面上的牌面或归属: %v", viewer, entry)
			}
			if _, has := entry["nickname"]; has {
				t.Fatalf("出牌阶段 %s 看到了牌是谁出的: %v", viewer, entry)
			}
		}
	}

	// 第三张上桌 → 投票阶段：亮牌、不归属，自己出的那张只有自己看得到标记
	u3Card := dixitLoad(t, p).Players[2].Hand[0]
	if _, err := p.Pick("cv1", "u3", u3Card); err != nil {
		t.Fatalf("pick u3: %v", err)
	}
	// 讲者和出过牌的人各有一张被标成自己的（讲者本来就知道自己出的哪张）；旁观的人没有
	own := map[string]int{"u1": storyCard, "u2": u2Card, "u3": u3Card}
	for _, viewer := range []string{"u1", "u2", "u3", "stranger"} {
		g := dixitView(t, p, viewer)
		if g["phase"] != phaseVote || g["vote_progress"] != "0/2" {
			t.Fatalf("%s: phase=%v vote_progress=%v", viewer, g["phase"], g["vote_progress"])
		}
		table := dixitTable(t, g)
		cards, mine := map[int]bool{}, 0
		for _, entry := range table {
			card, _ := entry["card"].(int)
			cards[card] = true
			if entry["player_idx"] != -1 {
				t.Fatalf("投票阶段 %s 看到了牌是谁出的: %v", viewer, entry)
			}
			if entry["mine"] == true {
				mine++
				if card != own[viewer] {
					t.Fatalf("%s 被标成自己的牌是 %d，其实他出的是 %d", viewer, card, own[viewer])
				}
			}
		}
		if !cards[storyCard] || !cards[u2Card] || !cards[u3Card] {
			t.Fatalf("%s: 投票阶段桌上的牌不对: %v", viewer, cards)
		}
		want := 0
		if own[viewer] != 0 {
			want = 1
		}
		if mine != want {
			t.Fatalf("%s: 标成自己的牌有 %d 张, want %d", viewer, mine, want)
		}
	}

	// 不能投自己出的那张；讲者和旁观的人不能投；位置要落在桌面上
	for _, id := range []string{"u2", "u3"} {
		pos := 0
		for i, tc := range dixitLoad(t, p).Table {
			if tc.Card == own[id] {
				pos = i + 1
			}
		}
		if pos == 0 {
			t.Fatalf("桌上没有 %s 出的牌", id)
		}
		if _, err := p.Vote("cv1", id, pos); err == nil || err.Error() != "不能投自己出的牌" {
			t.Fatalf("%s 投自己出的牌 err = %v, want 不能投自己出的牌", id, err)
		}
	}
	if _, err := p.Vote("cv1", "u1", 1); err != errNotYourTurn {
		t.Fatalf("讲者投票 err = %v, want errNotYourTurn", err)
	}
	if _, err := p.Vote("cv1", "stranger", 1); err != errNotYourTurn {
		t.Fatalf("旁观的人投票 err = %v, want errNotYourTurn", err)
	}
	for _, pos := range []int{0, 4, -1} {
		if _, err := p.Vote("cv1", "u2", pos); err == nil || err.Error() != "投票位置无效" {
			t.Fatalf("投第 %d 张 err = %v, want 投票位置无效", pos, err)
		}
	}
	if g := dixitView(t, p, "u2"); g["vote_progress"] != "0/2" || g["phase"] != phaseVote {
		t.Fatalf("被拒的票被记进去了: phase=%v vote_progress=%v", g["phase"], g["vote_progress"])
	}

	// 两个人都猜中讲者的牌 → 结算；每张牌是谁出的都亮出来
	for _, id := range []string{"u2", "u3"} {
		pos := 0
		for i, tc := range dixitLoad(t, p).Table {
			if tc.Card == storyCard {
				pos = i + 1
			}
		}
		if _, err := p.Vote("cv1", id, pos); err != nil {
			t.Fatalf("vote %s: %v", id, err)
		}
	}
	g := dixitView(t, p, "stranger")
	if g["phase"] != phaseReveal {
		t.Fatalf("phase = %v, want reveal", g["phase"])
	}
	if res, _ := g["last_result"].(string); !strings.Contains(res, "全员猜中") {
		t.Fatalf("结算文案不对: %q", g["last_result"])
	}
	for _, entry := range dixitTable(t, g) {
		nick, _ := entry["nickname"].(string)
		if entry["player_idx"] == -1 || nick == "" {
			t.Fatalf("结算后看不出牌是谁出的: %v", entry)
		}
	}
	// 下一轮：讲者轮到下一位，手牌补回 10 张，桌面清空
	if _, err := p.Next("cv1", "u1"); err != nil {
		t.Fatalf("next: %v", err)
	}
	g = dixitView(t, p, "u2")
	if g["phase"] != phaseStory || g["round"] != 2 || g["story_nickname"] != "玩家2" || g["clue"] != "" || len(dixitTable(t, g)) != 0 {
		t.Fatalf("下一轮: phase=%v round=%v story=%v clue=%q table=%d", g["phase"], g["round"], g["story_nickname"], g["clue"], len(dixitTable(t, g)))
	}
	me := g["me"].(map[string]any)
	if hand, _ := me["hand"].([]int); len(hand) != HandSize || me["is_story"] != true {
		t.Fatalf("下一轮讲者的手牌 = %d 张, is_story=%v", len(hand), me["is_story"])
	}
	st = dixitLoad(t, p)
	for i := range st.Players {
		if len(st.Players[i].Hand) != HandSize {
			t.Fatalf("下一轮玩家 %d 的手牌 = %d 张", i, len(st.Players[i].Hand))
		}
	}
}
