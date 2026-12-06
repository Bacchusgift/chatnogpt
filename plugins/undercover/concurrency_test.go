package undercover

import (
	"fmt"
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

// 读-改-写有锁：所有人同时操作，每一次都算数。
// 没有锁时每个操作是「读状态、改、写回」三步，并发时后写的会把先写的盖掉（文件存储下是同一个文件）
func TestConcurrentActionsKeepEveryUpdate(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	const n = 30
	ids := make([]string, n)
	players := make([]UPlayer, n)
	for i := range ids {
		ids[i] = fmt.Sprintf("p%02d", i)
		players[i] = UPlayer{ID: ids[i], Nickname: ids[i]}
	}
	if _, err := p.StartGame("cv1", players); err != nil {
		t.Fatalf("start: %v", err)
	}
	errs := make([]error, n)
	fns := make([]func(), n)

	// 30 个人同时点「我说完了」：30 次都记上才会进入投票
	for i := range ids {
		i := i
		fns[i] = func() { _, errs[i] = p.MarkDescribed("cv1", ids[i]) }
	}
	together(fns)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个人描述出错: %v", i, err)
		}
	}
	st, err := p.loadState("cv1")
	if err != nil {
		t.Fatal(err)
	}
	if st.Phase != phaseVote || len(st.Described) != n {
		t.Fatalf("同时描述后 phase=%s 已描述=%d（应为 %d）", st.Phase, len(st.Described), n)
	}

	// 30 个人同时投票，每人投下一个人：平票，进入下一轮。30 票都记上才会结算
	for i := range ids {
		i := i
		fns[i] = func() { _, errs[i] = p.Vote("cv1", ids[i], ids[(i+1)%n]) }
	}
	together(fns)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个人投票出错: %v", i, err)
		}
	}
	st, err = p.loadState("cv1")
	if err != nil {
		t.Fatal(err)
	}
	alive := 0
	for _, pl := range st.Players {
		if pl.Alive {
			alive++
		}
	}
	if st.Phase != phaseDescribe || st.Round != 2 || st.Winner != "" || alive != n {
		t.Fatalf("同时投票后 phase=%s round=%d winner=%q 存活=%d（应为 describe、2、空、%d）", st.Phase, st.Round, st.Winner, alive, n)
	}
}

// 登记房间（单步写：文件存储下读和写在同一把锁里）和开局（走 tx）同时进行：两项都要留下。
// 这条不依赖新加的锁，用来确认两把锁的先后顺序没有把哪一项锁掉或盖掉
func TestConcurrentRoomRegistrationAndStart(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	const rooms = 20
	errs := make([]error, rooms+1)
	fns := make([]func(), rooms+1)
	for i := 0; i < rooms; i++ {
		i := i
		fns[i] = func() { errs[i] = p.RegisterRoom(fmt.Sprintf("r%02d", i)) }
	}
	fns[rooms] = func() {
		_, errs[rooms] = p.StartGame("cv1", []UPlayer{{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}, {ID: "u3", Nickname: "丙"}})
	}
	together(fns)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个操作出错: %v", i, err)
		}
	}
	lost := []string{}
	for i := 0; i < rooms; i++ {
		if id := fmt.Sprintf("r%02d", i); !p.IsUCRoom(id) {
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
