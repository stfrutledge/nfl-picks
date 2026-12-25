package com.sfrut.nflpicks

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The game clock typed for Settings > Stream delay > Sync to my stream, on a number pad with no colon. */
class ClockTest {
    @Test
    fun digitsReadAsAClock() {
        assertEquals("2:06", clockText("206"))
        assertEquals("12:34", clockText("12:34"))
        assertEquals("45", clockText("0:45"))
        assertEquals("20", clockText("2:0"))      // 2:06 with its last digit deleted
        assertEquals("", clockText(""))
    }

    @Test
    fun secondsLeft() {
        assertEquals(126, clockSeconds("2:06"))
        assertEquals(45, clockSeconds("45"))
        assertEquals(900, clockSeconds("15:00"))
        assertNull(clockSeconds("2:75"))
        assertNull(clockSeconds(""))
    }
}
