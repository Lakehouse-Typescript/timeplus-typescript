;; As $lz4_encode, but searches longer for better matches: $attempts places for each one. $table has room for 256 KB and 4 bytes: the last
;; places of 4 bytes by their hash, for each place the way back to the one before it that has the same hash (0 if there is none), and the
;; match that was found.
(func $lz4_encode_high (export "lz4_encode_high") (param $start i32) (param $end i32) (param $table i32) (param $o i32) (param $attempts i32)
	(result i32)
	(local $last i32) (local $match_limit i32) (local $p i32) (local $m i32) (local $anchor i32) (local $next i32) (local $length i32)
	(local $longer i32)
	(memory.fill (local.get $table) (i32.const 0) (i32.const 131072))
	(local.set $last (i32.sub (local.get $end) (i32.const 12)))
	(local.set $match_limit (i32.sub (local.get $end) (i32.const 5)))
	(local.set $p (local.get $start))
	(local.set $anchor (local.get $start))
	(local.set $next (local.get $start))
	(block $done
		(loop $places
			(br_if $done (i32.gt_u (local.get $p) (local.get $last)))
			(local.set $next (call $lz4_remember (local.get $next) (local.get $p) (local.get $table)))
			(local.set $length (call $lz4_longest
				(local.get $p) (i32.const 3) (local.get $match_limit) (local.get $table) (local.get $attempts)))
			(if (i32.lt_u (local.get $length) (i32.const 4)) (then
				(local.set $p (i32.add (local.get $p) (i32.const 1)))
				(br $places)))
			(block $longest
				(loop $later
					(local.set $m (i32.load (i32.add (local.get $table) (i32.const 262144))))
					;; A longer match one byte later is worth a literal.
					(br_if $longest (i32.ge_u (local.get $p) (local.get $last)))
					(local.set $next (call $lz4_remember (local.get $next) (i32.add (local.get $p) (i32.const 1)) (local.get $table)))
					(local.set $longer (call $lz4_longest
						(i32.add (local.get $p) (i32.const 1)) (local.get $length) (local.get $match_limit) (local.get $table) (local.get $attempts)))
					(br_if $longest (i32.le_u (local.get $longer) (local.get $length)))
					(local.set $p (i32.add (local.get $p) (i32.const 1)))
					(local.set $length (local.get $longer))
					(br $later)))
			(local.set $o (call $lz4_sequence (local.get $anchor) (i32.sub (local.get $p) (local.get $anchor))
				(i32.sub (local.get $p) (local.get $m)) (local.get $length) (local.get $o)))
			(local.set $p (i32.add (local.get $p) (local.get $length)))
			(local.set $anchor (local.get $p))
			(br $places)))
	(call $lz4_sequence (local.get $anchor) (i32.sub (local.get $end) (local.get $anchor)) (i32.const 0) (i32.const 0) (local.get $o)))

;; Adds the places from $next to $p and gives the one behind them.
(func $lz4_remember (param $next i32) (param $p i32) (param $table i32) (result i32)
	(local $slot i32) (local $distance i32)
	(block $done
		(loop $places
			(br_if $done (i32.gt_u (local.get $next) (local.get $p)))
			(local.set $slot (i32.add (local.get $table) (i32.shl
				(i32.shr_u (i32.mul (i32.load (local.get $next)) (i32.const 0x9e3779b1)) (i32.const 17))
				(i32.const 2))))
			(local.set $distance (i32.sub (local.get $next) (i32.load (local.get $slot))))
			(i32.store (local.get $slot) (local.get $next))
			(i32.store16
				(i32.add (i32.add (local.get $table) (i32.const 131072)) (i32.shl (i32.and (local.get $next) (i32.const 65535)) (i32.const 1)))
				(select (local.get $distance) (i32.const 0) (i32.lt_u (local.get $distance) (i32.const 65536))))
			(local.set $next (i32.add (local.get $next) (i32.const 1)))
			(br $places)))
	(local.get $next))

;; The length of the best match for $p if it is longer than $best, else $best. Its place goes behind the tables.
(func $lz4_longest (param $p i32) (param $best i32) (param $limit i32) (param $table i32) (param $attempts i32) (result i32)
	(local $m i32) (local $step i32) (local $word i32) (local $length i32)
	(local.set $m (local.get $p))
	(local.set $word (i32.load (local.get $p)))
	(block $done
		(loop $search
			(br_if $done (i32.ge_u (i32.add (local.get $p) (local.get $best)) (local.get $limit)))
			(local.set $step (i32.load16_u
				(i32.add (i32.add (local.get $table) (i32.const 131072)) (i32.shl (i32.and (local.get $m) (i32.const 65535)) (i32.const 1)))))
			(br_if $done (i32.eqz (local.get $step)))
			(local.set $m (i32.sub (local.get $m) (local.get $step)))
			(br_if $done (i32.gt_u (i32.sub (local.get $p) (local.get $m)) (i32.const 65535)))
			;; A longer match also has the 4 bytes at its end.
			(if (i32.eq
					(i32.load (i32.sub (i32.add (local.get $m) (local.get $best)) (i32.const 3)))
					(i32.load (i32.sub (i32.add (local.get $p) (local.get $best)) (i32.const 3)))) (then
				(if (i32.eq (i32.load (local.get $m)) (local.get $word)) (then
					(local.set $length (i32.sub
						(call $lz4_match_end
							(i32.add (local.get $p) (i32.const 4)) (i32.add (local.get $m) (i32.const 4)) (local.get $limit))
						(local.get $p)))
					(if (i32.gt_u (local.get $length) (local.get $best)) (then
						(local.set $best (local.get $length))
						(i32.store (i32.add (local.get $table) (i32.const 262144)) (local.get $m))))))))
			(local.set $attempts (i32.sub (local.get $attempts) (i32.const 1)))
			(br_if $search (local.get $attempts))))
	(local.get $best))
