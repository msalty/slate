package main

import "syscall"

// version is the image's release, set at build time from the release tag
// (see docker/Dockerfile and the docker workflow). Local builds say "dev".
var version = "dev"

// Server is the admin page's view of the container itself.
type Server struct {
	Version string
	Free    int64 // bytes free for writing on the vault volume
	Total   int64 // the volume's size
	UsedPct int   // 0-100
	Low     bool  // little enough left that syncs will soon fail
	Err     bool  // the volume could not be measured
}

// lowSpace is under 2 GiB or under 5% free. Past that, WebDAV writes start
// failing with 507, which Slate reports as the server being out of space.
func lowSpace(free, total int64) bool {
	return free < 2<<30 || free*20 < total
}

func serverStatus(env Env) Server {
	s := Server{Version: version}
	var st syscall.Statfs_t
	if err := syscall.Statfs(env.VaultDir, &st); err != nil || st.Blocks == 0 {
		s.Err = true
		return s
	}
	bsize := int64(st.Bsize)
	s.Free = int64(st.Bavail) * bsize
	s.Total = int64(st.Blocks) * bsize
	s.UsedPct = int(100 - s.Free*100/s.Total)
	s.Low = lowSpace(s.Free, s.Total)
	return s
}
