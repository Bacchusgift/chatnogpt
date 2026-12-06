package dixit

import (
	"sync"
	"testing"
)

// together 让一组函数同一时刻开始，全部返回后才结束
func together(fns []func()) {
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, fn := range fns {
		wg.Add(1)
		go func(fn func()) {
			defer wg.Done()
			<-start
			fn()
		}(fn)
	}
	close(start)
	wg.Wait()
}

// 读-改-写有锁：几个人同时出牌、同时投票，每一次都算数。
// 没有锁时每个操作是「读状态、改、写回」三步，并发时后写的会把先写的盖掉（文件存储下是同一个文件）。
// 一局最多 6 个人，并发的窗口小，所以连着跑 20 局。
func TestConcurrentPicksAndVotesKeepEveryUpdate(t *testing.T) {
	const n, rounds = 6, 20
	p := dxTestPlugin(t.TempDir())
	players := dixitPlayers(n)
	for round := 1; round <= rounds; round++ {
		if _, err := p.StartGame("cv1", players[0].ID, players); err != nil {
			t.Fatalf("第 %d 局开局: %v", round, err)
		}
		st, err := p.loadState("cv1")
		if err != nil {
			t.Fatalf("第 %d 局读状态: %v", round, err)
		}
		if _, err := p.StoryPlay("cv1", players[0].ID, st.Players[0].Hand[0]); err != nil {
			t.Fatalf("第 %d 局讲者出牌: %v", round, err)
		}

		// 5 个人同时出牌：5 张都上桌才会进入投票
		st, err = p.loadState("cv1")
		if err != nil {
			t.Fatalf("第 %d 局读状态: %v", round, err)
		}
		errs := make([]error, n)
		fns := make([]func(), 0, n-1)
		for i := 1; i < n; i++ {
			i := i
			fns = append(fns, func() { _, errs[i] = p.Pick("cv1", players[i].ID, st.Players[i].Hand[0]) })
		}
		together(fns)
		for i, e := range errs {
			if i > 0 && e != nil {
				t.Fatalf("第 %d 局第 %d 个人出牌出错: %v", round, i, e)
			}
		}
		st, err = p.loadState("cv1")
		if err != nil {
			t.Fatalf("第 %d 局读状态: %v", round, err)
		}
		if st.Phase != phaseVote || len(st.Table) != n {
			t.Fatalf("第 %d 局同时出牌后 phase=%s 桌上=%d 张（应为 vote、%d 张）", round, st.Phase, len(st.Table), n)
		}

		// 5 个人同时投票，各投一张不是自己出的：5 票都记上才会结算
		table := st.Table
		errs = make([]error, n)
		fns = fns[:0]
		for i := 1; i < n; i++ {
			i := i
			pos := 0
			for k, tc := range table {
				if tc.PlayerIdx != i {
					pos = k + 1
					break
				}
			}
			fns = append(fns, func() { _, errs[i] = p.Vote("cv1", players[i].ID, pos) })
		}
		together(fns)
		for i, e := range errs {
			if i > 0 && e != nil {
				t.Fatalf("第 %d 局第 %d 个人投票出错: %v", round, i, e)
			}
		}
		if st, err = p.loadState("cv1"); err != nil {
			t.Fatalf("第 %d 局读状态: %v", round, err)
		}
		if st.Phase != phaseReveal {
			t.Fatalf("第 %d 局同时投票后 phase=%s（应为 reveal）", round, st.Phase)
		}
	}
}

// 登记房间（单步写：文件存储下读和写在同一把锁里）和开局（走 tx）同时进行：两项都要留下。
// 这条不依赖新加的锁，用来确认两把锁的先后顺序没有把哪一项锁掉或盖掉
func TestConcurrentRoomRegistrationAndStart(t *testing.T) {
	const rooms = 12
	p := dxTestPlugin(t.TempDir())
	players := dixitPlayers(3)
	errs := make([]error, rooms+1)
	fns := make([]func(), rooms+1)
	for i := 0; i < rooms; i++ {
		id := "r" + itoa(i)
		fns[i] = func() { errs[i] = p.RegisterRoom(id) }
	}
	fns[rooms] = func() { _, errs[rooms] = p.StartGame("cv1", players[0].ID, players) }
	together(fns)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个操作出错: %v", i, err)
		}
	}
	lost := []string{}
	for i := 0; i < rooms; i++ {
		if id := "r" + itoa(i); !p.IsDixitRoom(id) {
			lost = append(lost, id)
		}
	}
	if len(lost) > 0 {
		t.Fatalf("同时登记时丢了 %d 个房间: %v", len(lost), lost)
	}
	if _, err := p.loadState("cv1"); err != nil {
		t.Fatalf("同时登记房间时开局丢了: %v", err)
	}
}
