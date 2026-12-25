;; Writes a day as `YYYY-MM-DD`. Days are counted from the first of March of the year 0, so that leap days are the last ones of a year.
(func $day_text (param $day i32) (param $o i32)
	(local $era i32) (local $year i32) (local $month i32) (local $digits i64)
	(local.set $era (i32.div_u (local.get $day) (i32.const 146097)))
	(local.set $day (i32.sub (local.get $day) (i32.mul (local.get $era) (i32.const 146097))))
	(local.set $year (i32.div_u
		(i32.sub
			(i32.add (i32.sub (local.get $day) (i32.div_u (local.get $day) (i32.const 1460))) (i32.div_u (local.get $day) (i32.const 36524)))
			(i32.div_u (local.get $day) (i32.const 146096)))
		(i32.const 365)))
	(local.set $day (i32.sub (local.get $day) (i32.sub
		(i32.add (i32.mul (local.get $year) (i32.const 365)) (i32.shr_u (local.get $year) (i32.const 2)))
		(i32.div_u (local.get $year) (i32.const 100)))))
	(local.set $month (i32.div_u (i32.add (i32.mul (local.get $day) (i32.const 5)) (i32.const 2)) (i32.const 153)))
	(local.set $day (i32.sub
		(local.get $day)
		(i32.div_u (i32.add (i32.mul (local.get $month) (i32.const 153)) (i32.const 2)) (i32.const 5))))
	(local.set $year (i32.add (local.get $year) (i32.mul (local.get $era) (i32.const 400))))
	(local.set $month (i32.add (local.get $month) (i32.const 3)))
	(if (i32.gt_u (local.get $month) (i32.const 12)) (then
		(local.set $month (i32.sub (local.get $month) (i32.const 12)))
		(local.set $year (i32.add (local.get $year) (i32.const 1)))))
	(local.set $digits (i64.or (i64.const 0x3030303030303030) (call $eight_digits (i64.extend_i32_u (i32.add
		(i32.add (i32.mul (local.get $year) (i32.const 10000)) (i32.mul (local.get $month) (i32.const 100)))
		(i32.add (local.get $day) (i32.const 1)))))))
	(i64.store (local.get $o) (i64.or
		(i64.or (i64.and (local.get $digits) (i64.const 0xffffffff)) (i64.const 0x2d00002d00000000))
		(i64.shl (i64.and (i64.shr_u (local.get $digits) (i64.const 32)) (i64.const 0xffff)) (i64.const 40))))
	(i32.store16 offset=8 (local.get $o) (i32.wrap_i64 (i64.shr_u (local.get $digits) (i64.const 48)))))

;; Writes $count days, integers of 64 bits, one behind the other to $o. They are counted from 1970 and not before the year 0.
(func $days_write (export "days_write") (param $from i32) (param $count i32) (param $o i32)
	(local $last i32)
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(call $day_text (i32.add (i32.load (local.get $from)) (i32.const 719468)) (local.get $o))
			(local.set $o (i32.add (local.get $o) (i32.const 10)))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next))))

;; Writes $count times as `YYYY-MM-DD hh:mm:ss` one behind the other to $o, with a point and $scale digits behind it if $scale is not 0. They
;; are integers of 64 bits, counted from 1970 in units of 10^-$scale seconds, and not before 1900. $shifts has the seconds to add to each.
;; Up to 8 bytes behind the output may be written to.
(func $times_write (export "times_write") (param $from i32) (param $count i32) (param $shifts i32) (param $scale i32) (param $o i32)
	(local $last i32) (local $day i32) (local $known i32) (local $text i32) (local $rest i32) (local $hours i32) (local $minutes i32)
	(local $size i32) (local $unit i64) (local $fill i64) (local $value i64) (local $seconds i64) (local $digits i64)
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(local.set $unit (i64.const 1))
	(local.set $rest (local.get $scale))
	(block $ready
		(loop $power
			(br_if $ready (i32.eqz (local.get $rest)))
			(local.set $unit (i64.mul (local.get $unit) (i64.const 10)))
			(local.set $rest (i32.sub (local.get $rest) (i32.const 1)))
			(br $power)))
	(local.set $fill (i64.div_u (i64.const 1000000000) (local.get $unit)))
	(local.set $size (i32.const 19))
	(if (local.get $scale) (then (local.set $size (i32.add (local.get $scale) (i32.const 20)))))
	(local.set $known (i32.const -1))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			;; From 1900 on, so that there are no negative numbers.
			(local.set $value (i64.add (i64.load (local.get $from)) (i64.mul (local.get $unit) (i64.const 2208988800))))
			(local.set $seconds (local.get $value))
			(if (local.get $scale) (then (local.set $seconds (i64.div_u (local.get $value) (local.get $unit)))))
			(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $seconds) (local.get $unit))))
			;; 693901 days are between the first of March of the year 0 and 1900.
			(local.set $seconds (i64.add
				(i64.add (local.get $seconds) (i64.const 59953046400))
				(i64.extend_i32_s (i32.load (local.get $shifts)))))
			(local.set $day (i32.wrap_i64 (i64.div_u (local.get $seconds) (i64.const 86400))))
			(local.set $rest (i32.wrap_i64 (i64.sub
				(local.get $seconds)
				(i64.mul (i64.extend_i32_u (local.get $day)) (i64.const 86400)))))
			;; Many times are of the same day as the one before them.
			(if (i32.eq (local.get $day) (local.get $known))
				(then (v128.store (local.get $o) (v128.load (local.get $text))))
				(else (call $day_text (local.get $day) (local.get $o))))
			(local.set $known (local.get $day))
			(local.set $text (local.get $o))
			(local.set $minutes (i32.div_u (local.get $rest) (i32.const 60)))
			(local.set $rest (i32.sub (local.get $rest) (i32.mul (local.get $minutes) (i32.const 60))))
			(local.set $hours (i32.div_u (local.get $minutes) (i32.const 60)))
			(local.set $minutes (i32.sub (local.get $minutes) (i32.mul (local.get $hours) (i32.const 60))))
			(local.set $digits (i64.or (i64.const 0x3030303030303030) (call $eight_digits (i64.extend_i32_u (i32.add
				(i32.add (i32.mul (local.get $hours) (i32.const 10000)) (i32.mul (local.get $minutes) (i32.const 100)))
				(local.get $rest))))))
			(i32.store8 offset=10 (local.get $o) (i32.const 32))
			(i64.store offset=11 (local.get $o) (i64.or
				(i64.or
					(i64.and (i64.shr_u (local.get $digits) (i64.const 16)) (i64.const 0xffff))
					(i64.and (i64.shr_u (local.get $digits) (i64.const 8)) (i64.const 0xffff000000)))
				(i64.or (i64.and (local.get $digits) (i64.const 0xffff000000000000)) (i64.const 0x00003a00003a0000))))
			(if (local.get $scale) (then
				(i32.store8 offset=19 (local.get $o) (i32.const 46))
				(local.set $value (i64.mul (local.get $value) (local.get $fill)))
				(local.set $seconds (i64.div_u (local.get $value) (i64.const 10)))
				(i64.store offset=20 (local.get $o) (i64.or (i64.const 0x3030303030303030) (call $eight_digits (local.get $seconds))))
				(i32.store8 offset=28 (local.get $o) (i32.add
					(i32.const 48)
					(i32.wrap_i64 (i64.sub (local.get $value) (i64.mul (local.get $seconds) (i64.const 10))))))))
			(local.set $o (i32.add (local.get $o) (local.get $size)))
			(local.set $shifts (i32.add (local.get $shifts) (i32.const 4)))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next))))
