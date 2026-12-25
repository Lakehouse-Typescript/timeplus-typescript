;; Decompresses the LZ4 block in [$p, $end) to memory from $at on, and gives the end of the output or -1 for bytes that are no valid
;; block. Up to 32 bytes behind $limit may be written to, and up to 16 behind $end are read.
(func $lz4_decode (export "lz4_decode") (param $p i32) (param $end i32) (param $at i32) (param $limit i32) (result i32)
	(local $o i32) (local $token i32) (local $length i32) (local $more i32) (local $distance i32) (local $m i32) (local $stop i32)
	(local.set $o (local.get $at))
	(loop $next
		(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (local.get $o))))
		(local.set $token (i32.load8_u (local.get $p)))
		(local.set $p (i32.add (local.get $p) (i32.const 1)))

		;; bytes that are copied from the input
		(local.set $length (i32.shr_u (local.get $token) (i32.const 4)))
		(if (i32.eq (local.get $length) (i32.const 15)) (then
			(loop $size
				(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (i32.const -1))))
				(local.set $more (i32.load8_u (local.get $p)))
				(local.set $p (i32.add (local.get $p) (i32.const 1)))
				(local.set $length (i32.add (local.get $length) (local.get $more)))
				(br_if $size (i32.eq (local.get $more) (i32.const 255))))))
		(if (i32.gt_u (local.get $length) (i32.sub (local.get $end) (local.get $p))) (then (return (i32.const -1))))
		(if (i32.gt_u (local.get $length) (i32.sub (local.get $limit) (local.get $o))) (then (return (i32.const -1))))
		(local.set $stop (i32.add (local.get $o) (local.get $length)))
		(local.set $m (local.get $p))
		(loop $copy
			(v128.store (local.get $o) (v128.load (local.get $m)))
			(local.set $o (i32.add (local.get $o) (i32.const 16)))
			(local.set $m (i32.add (local.get $m) (i32.const 16)))
			(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
		(local.set $o (local.get $stop))
		(local.set $p (i32.add (local.get $p) (local.get $length)))
		(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (local.get $o))))

		;; bytes that are copied from the output
		(if (i32.gt_u (i32.add (local.get $p) (i32.const 2)) (local.get $end)) (then (return (i32.const -1))))
		(local.set $distance (i32.load16_u (local.get $p)))
		(local.set $p (i32.add (local.get $p) (i32.const 2)))
		(local.set $length (i32.add (i32.and (local.get $token) (i32.const 15)) (i32.const 4)))
		(if (i32.eq (local.get $length) (i32.const 19)) (then
			(loop $size
				(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (i32.const -1))))
				(local.set $more (i32.load8_u (local.get $p)))
				(local.set $p (i32.add (local.get $p) (i32.const 1)))
				(local.set $length (i32.add (local.get $length) (local.get $more)))
				(br_if $size (i32.eq (local.get $more) (i32.const 255))))))
		(if (i32.eqz (local.get $distance)) (then (return (i32.const -1))))
		(if (i32.gt_u (local.get $distance) (i32.sub (local.get $o) (local.get $at))) (then (return (i32.const -1))))
		(if (i32.gt_u (local.get $length) (i32.sub (local.get $limit) (local.get $o))) (then (return (i32.const -1))))
		(local.set $stop (i32.add (local.get $o) (local.get $length)))
		(local.set $m (i32.sub (local.get $o) (local.get $distance)))
		(if (i32.and (i32.eq (local.get $distance) (i32.const 1)) (i32.gt_u (local.get $length) (i32.const 64))) (then
			(memory.fill (local.get $o) (i32.load8_u (local.get $m)) (local.get $length))
			(local.set $o (local.get $stop))
			(br $next)))
		(if (i32.ge_u (local.get $distance) (i32.const 16))
			(then
				(loop $copy
					(v128.store (local.get $o) (v128.load (local.get $m)))
					(local.set $o (i32.add (local.get $o) (i32.const 16)))
					(local.set $m (i32.add (local.get $m) (i32.const 16)))
					(br_if $copy (i32.lt_u (local.get $o) (local.get $stop)))))
			(else
				;; The first bytes one by one. They repeat, so that what follows can be copied from at least 8 bytes before.
				(if (i32.lt_u (local.get $distance) (i32.const 8)) (then
					(local.set $more (i32.add (local.get $m) (i32.const 8)))
					(loop $copy
						(i32.store8 (local.get $o) (i32.load8_u (local.get $m)))
						(local.set $o (i32.add (local.get $o) (i32.const 1)))
						(local.set $m (i32.add (local.get $m) (i32.const 1)))
						(br_if $copy (i32.lt_u (local.get $m) (local.get $more))))
					;; so many bytes before the output that it is a multiple of the distance
					(local.set $m (i32.sub (local.get $o) (i32.mul (local.get $distance)
						(i32.div_u (i32.add (local.get $distance) (i32.const 7)) (local.get $distance)))))))
				(loop $copy
					(i64.store (local.get $o) (i64.load (local.get $m)))
					(local.set $o (i32.add (local.get $o) (i32.const 8)))
					(local.set $m (i32.add (local.get $m) (i32.const 8)))
					(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))))
		(local.set $o (local.get $stop))
		(br $next))
	(unreachable))
